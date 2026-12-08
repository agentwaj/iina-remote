import Foundation
import Observation
import UIKit

@Observable
final class WebSocketManager {
    private static let connectionDataKey = "SavedConnectionData"
    /// Raise when the app starts relying on newer plugin commands or messages.
    /// See PROTOCOL_VERSION in the plugin's server.ts.
    private static let minimumPluginProtocolVersion = 4
    /// How often the scrubber may ask IINA to show a new frame while dragged.
    private static let previewSeekInterval: TimeInterval = 0.15

    private(set) var connectionStatus: ConnectionStatus = .disconnected
    private(set) var errorMessage: String = ""
    private(set) var currentTitle: String = ""
    private(set) var subtitleTracks: [SubtitleTrack] = []
    /// 0 when subtitles are off.
    private(set) var currentSubtitleId: Int = 0
    /// nil until the plugin reports it.
    private(set) var playback: PlaybackState?
    /// nil when the file has none, or before the plugin finds it.
    private(set) var artwork: UIImage?
    private(set) var imdbRating: IMDbRating?
    private(set) var releaseYear: Int?
    /// The connected plugin is too old for this app; set from its hello message.
    private(set) var isPluginOutdated = false

    @ObservationIgnored private var webSocketTask: URLSessionWebSocketTask?
    @ObservationIgnored private var connectionData: ConnectionData?
    @ObservationIgnored private var hasReceivedHello = false
    @ObservationIgnored private var isManualDisconnect = false
    @ObservationIgnored private var isAutoConnecting = false
    @ObservationIgnored private let urlSession: URLSession
    @ObservationIgnored private var socketEventsTask: Task<Void, Never>?
    /// Where the user last let go of the scrubber, until IINA reports arriving there.
    @ObservationIgnored private var pendingSeek: (target: Double, deadline: Date)?
    @ObservationIgnored private var lastPreviewSeekAt: Date = .distantPast
    /// Commands given while not connected, sent once the socket opens.
    @ObservationIgnored private var pendingCommands: [RemoteCommand] = []
    /// Set while reconnecting after a working socket died, so it's tried once.
    @ObservationIgnored private var hasRetriedDrop = false

    init() {
        // URLSession calls its delegate on a background queue, so the delegate
        // only forwards open/close events here, onto the main actor.
        let (events, continuation) = AsyncStream.makeStream(of: SocketEvent.self)
        urlSession = URLSession(
            configuration: .default,
            delegate: SocketEventDelegate(events: continuation),
            delegateQueue: nil
        )
        socketEventsTask = Task { [weak self] in
            for await event in events {
                self?.handle(event)
            }
        }
    }

    // MARK: - Persistence

    private func saveConnectionData(_ data: ConnectionData) {
        do {
            let encoded = try JSONEncoder().encode(data)
            UserDefaults.standard.set(encoded, forKey: Self.connectionDataKey)
        } catch {}
    }

    private func loadSavedConnectionData() -> ConnectionData? {
        guard let data = UserDefaults.standard.data(forKey: Self.connectionDataKey) else { return nil }
        do {
            return try JSONDecoder().decode(ConnectionData.self, from: data)
        } catch {
            clearSavedConnectionData()
            return nil
        }
    }

    private func clearSavedConnectionData() {
        clearMediaInfo()
        UserDefaults.standard.removeObject(forKey: Self.connectionDataKey)
    }

    private func clearMediaInfo() {
        currentTitle = ""
        subtitleTracks = []
        currentSubtitleId = 0
        playback = nil
        artwork = nil
        imdbRating = nil
        releaseYear = nil
        pendingSeek = nil
    }

    func autoConnectIfPossible() {
        guard let savedData = loadSavedConnectionData() else { return }
        isAutoConnecting = true
        connect(to: savedData)
    }

    func connect(to connectionData: ConnectionData) {
        self.connectionData = connectionData
        connectionStatus = .connecting
        errorMessage = ""
        isManualDisconnect = false
        isPluginOutdated = false
        hasReceivedHello = false

        // Close any previous socket (e.g. one left over from before the app was
        // backgrounded). Its events are ignored by the identity checks below.
        webSocketTask?.cancel(with: .goingAway, reason: nil)

        let url = URL(string: "ws://\(connectionData.host):\(connectionData.port)")!
        let task = urlSession.webSocketTask(with: url)
        webSocketTask = task

        task.resume()
        Task { await receiveMessages(on: task) }

        // Set a timeout for connection
        Task {
            try? await Task.sleep(for: .seconds(10))
            // A newer connect() owns the state now.
            guard task === webSocketTask, connectionStatus == .connecting else { return }

            connectionStatus = .disconnected
            pendingCommands = []

            if isAutoConnecting {
                clearSavedConnectionData()
                isAutoConnecting = false
            } else {
                errorMessage = "Connection timeout - make sure IINA server is running and reachable"
            }
        }
    }

    func disconnect() {
        isManualDisconnect = true
        webSocketTask?.cancel(with: .goingAway, reason: nil)
        webSocketTask = nil
        connectionData = nil
        pendingCommands = []
        connectionStatus = .disconnected
        errorMessage = ""

        clearSavedConnectionData()
    }

    /// Pass 0 to turn subtitles off.
    func selectSubtitle(_ id: Int) {
        sendCommand("setSubtitle", subtitleId: id)
    }

    func togglePlayPause() {
        guard let playback else { return }
        setPaused(!playback.paused)
    }

    /// Works while disconnected too (from the lock screen): it reconnects.
    func setPaused(_ paused: Bool) {
        guard var state = playback, state.paused != paused else { return }
        sendCommand(paused ? "pause" : "play")

        // Answer the tap right away; the plugin's update confirms it. Pausing
        // also stops the position, but resuming waits for IINA to actually move.
        let now = Date()
        if !state.paused {
            state.position = state.position(at: now)
            state.rate = 0
            state.updatedAt = now
        }
        state.paused.toggle()
        playback = state
    }

    /// While the scrubber is dragged: shows the frame on the Mac, throttled,
    /// at the nearest keyframe so IINA keeps up.
    func previewSeek(to position: Double) {
        // Not worth reconnecting for: the final seek on release is what counts.
        guard connectionStatus == .connected else { return }
        let now = Date()
        guard now.timeIntervalSince(lastPreviewSeekAt) >= Self.previewSeekInterval else { return }
        lastPreviewSeekAt = now
        sendCommand("seekTo", position: position, exact: false)
    }

    func seek(to position: Double) {
        guard var state = playback else { return }
        sendCommand("seekTo", position: position, exact: true)

        let now = Date()
        state.position = position
        state.updatedAt = now
        playback = state
        pendingSeek = (position, now.addingTimeInterval(2))
    }

    func sendCommand(_ command: String, subtitleId: Int? = nil, position: Double? = nil, exact: Bool? = nil) {
        guard let connectionData else { return }

        let remoteCommand = RemoteCommand(
            command: command,
            subtitleId: subtitleId,
            position: position,
            exact: exact
        )

        guard connectionStatus == .connected, let task = webSocketTask else {
            // Lock screen commands can come after the socket dropped while the
            // app was suspended: send them once reconnected.
            pendingCommands.append(remoteCommand)
            if connectionStatus == .disconnected {
                connect(to: connectionData)
            }
            return
        }
        send(remoteCommand, on: task, isRetry: false)
    }

    private func send(_ remoteCommand: RemoteCommand, on task: URLSessionWebSocketTask, isRetry: Bool) {
        let data: Data
        do {
            data = try JSONEncoder().encode(remoteCommand)
        } catch {
            errorMessage = "Failed to encode command: \(error.localizedDescription)"
            return
        }

        Task {
            do {
                try await task.send(.data(data))
            } catch {
                // The socket may have died while the app was suspended; the
                // receive loop notices too and reconnects. Try once more there.
                if !isRetry, !isManualDisconnect, let connectionData {
                    if connectionStatus == .connected, let current = webSocketTask, current !== task {
                        send(remoteCommand, on: current, isRetry: true)
                    } else {
                        pendingCommands.append(remoteCommand)
                        if connectionStatus == .disconnected {
                            connect(to: connectionData)
                        }
                    }
                    return
                }
                guard task === webSocketTask else { return }
                errorMessage = "Failed to send command: \(error.localizedDescription)"
            }
        }
    }

    private func handlePlaybackUpdate(_ update: PlaybackUpdate) {
        let now = Date()
        var position = update.position

        // Preview seeks from the drag can land after the user lets go. Keep
        // showing where they let go, so the scrubber doesn't jump back, until
        // the final seek arrives or it's clearly not going to.
        if let pendingSeek {
            if now < pendingSeek.deadline, abs(update.position - pendingSeek.target) > 0.5, let playback {
                position = playback.position(at: now)
            } else {
                self.pendingSeek = nil
            }
        }

        playback = PlaybackState(
            paused: update.paused,
            position: position,
            duration: update.duration,
            rate: update.rate,
            updatedAt: now
        )
    }

    private func handleDetailsUpdate(_ update: DetailsUpdate) {
        imdbRating = update.imdb
        releaseYear = update.year
        guard let encoded = update.artwork else {
            artwork = nil
            return
        }
        // The plugin always sends a JPEG it made itself, so this failing is a bug.
        guard let data = Data(base64Encoded: encoded), let image = UIImage(data: data) else {
            artwork = nil
            errorMessage = "The plugin sent artwork this app couldn't read."
            return
        }
        artwork = image
    }

    // MARK: - Socket events

    private func receiveMessages(on task: URLSessionWebSocketTask) async {
        while true {
            let message: URLSessionWebSocketTask.Message
            do {
                message = try await task.receive()
            } catch {
                handleReceiveFailure(error, on: task)
                return
            }

            // A message still buffered on a replaced socket would confuse the hello check.
            guard task === webSocketTask else { return }

            switch message {
            case let .data(data):
                handleMessage(data)
            case let .string(string):
                if let data = string.data(using: .utf8) {
                    handleMessage(data)
                }
            @unknown default:
                break
            }
        }
    }

    private func handleReceiveFailure(_ error: Error, on task: URLSessionWebSocketTask) {
        // A failure from a replaced socket says nothing about the current one.
        guard task === webSocketTask else { return }

        let wasConnected = connectionStatus == .connected
        connectionStatus = .disconnected

        guard !isManualDisconnect else { return }

        if isAutoConnecting {
            pendingCommands = []
            clearSavedConnectionData()
            isAutoConnecting = false
            return
        }

        // A socket that worked and then died, usually because iOS suspended
        // the app while IINA was paused: reconnect once, quietly.
        if wasConnected, !hasRetriedDrop, let connectionData {
            hasRetriedDrop = true
            connect(to: connectionData)
            return
        }

        pendingCommands = []
        errorMessage = "Connection failed: \(error.localizedDescription)"
    }

    private func handle(_ event: SocketEvent) {
        switch event {
        case let .opened(task):
            guard task === webSocketTask else { return }

            connectionStatus = .connected
            // Anything from earlier attempts no longer applies.
            errorMessage = ""

            if let connectionData {
                saveConnectionData(connectionData)
            }

            isAutoConnecting = false
            hasRetriedDrop = false

            // First, so the plugin has it before any command below. A socket
            // keeps messages in order.
            if let connectionData {
                sendAuth(token: connectionData.token, on: task)
            }

            let pending = pendingCommands
            pendingCommands = []
            for command in pending {
                send(command, on: task, isRetry: true)
            }

        case let .closed(task):
            guard task === webSocketTask else { return }

            connectionStatus = .disconnected
        }
    }

    private func sendAuth(token: String, on task: URLSessionWebSocketTask) {
        let data: Data
        do {
            data = try JSONEncoder().encode(AuthMessage(token: token))
        } catch {
            errorMessage = "Failed to encode sign-in: \(error.localizedDescription)"
            return
        }
        Task {
            do {
                try await task.send(.data(data))
            } catch {
                // The receive loop sees the dead socket too and handles it.
                guard task === webSocketTask else { return }
                errorMessage = "Failed to send sign-in: \(error.localizedDescription)"
            }
        }
    }

    private func handleMessage(_ data: Data) {
        let messageType = (try? JSONDecoder().decode(MessageEnvelope.self, from: data))?.type

        // The token is wrong: IINA was paired again since this phone scanned.
        // Forget it so the app doesn't keep trying, and say what to do.
        if messageType == "unauthorized" {
            disconnect()
            errorMessage = "IINA no longer recognizes this phone. Press Q in IINA and scan the new QR code."
            return
        }

        if let hello = try? JSONDecoder().decode(HelloMessage.self, from: data),
           hello.type == "hello"
        {
            hasReceivedHello = true
            isPluginOutdated = hello.protocolVersion < Self.minimumPluginProtocolVersion
            return
        }

        // Hello is always sent first, so plugins from before the handshake
        // reveal themselves by pushing anything else before it.
        if messageType != nil, !hasReceivedHello {
            isPluginOutdated = true
        }

        // Try to decode as TitleUpdate first
        if let titleUpdate = try? JSONDecoder().decode(TitleUpdate.self, from: data),
           titleUpdate.type == "title"
        {
            currentTitle = titleUpdate.title
            return
        }

        if let subtitleUpdate = try? JSONDecoder().decode(SubtitleUpdate.self, from: data),
           subtitleUpdate.type == "subtitles"
        {
            subtitleTracks = subtitleUpdate.tracks
            currentSubtitleId = subtitleUpdate.currentId
            return
        }

        if let playbackUpdate = try? JSONDecoder().decode(PlaybackUpdate.self, from: data),
           playbackUpdate.type == "playback"
        {
            handlePlaybackUpdate(playbackUpdate)
            return
        }

        if let detailsUpdate = try? JSONDecoder().decode(DetailsUpdate.self, from: data),
           detailsUpdate.type == "details"
        {
            handleDetailsUpdate(detailsUpdate)
            return
        }

        // A pushed message from a newer plugin that this app doesn't know yet.
        if messageType != nil { return }

        // Otherwise, try to decode as CommandResponse
        do {
            let response = try JSONDecoder().decode(CommandResponse.self, from: data)
            if response.ok {
                // A command just went through, so any earlier error is stale.
                errorMessage = ""
            } else {
                errorMessage = response.error ?? "Unknown error"
            }
        } catch {
            errorMessage = "Invalid response: \(error.localizedDescription)"
        }
    }
}

private enum SocketEvent: Sendable {
    case opened(URLSessionWebSocketTask)
    case closed(URLSessionWebSocketTask)
}

/// URLSession requires a thread-safe delegate. This one holds no state of its
/// own and just hands events to the manager through the stream.
private nonisolated final class SocketEventDelegate: NSObject, URLSessionWebSocketDelegate, Sendable {
    private let events: AsyncStream<SocketEvent>.Continuation

    init(events: AsyncStream<SocketEvent>.Continuation) {
        self.events = events
    }

    func urlSession(_: URLSession, webSocketTask: URLSessionWebSocketTask, didOpenWithProtocol _: String?) {
        events.yield(.opened(webSocketTask))
    }

    func urlSession(_: URLSession, webSocketTask: URLSessionWebSocketTask, didCloseWith _: URLSessionWebSocketTask.CloseCode, reason _: Data?) {
        events.yield(.closed(webSocketTask))
    }
}
