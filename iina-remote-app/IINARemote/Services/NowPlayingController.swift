import AVFoundation
import MediaPlayer
import Observation

/// Puts IINA's playback on the lock screen, Control Center and headphone
/// controls, as if this app were playing it.
///
/// iOS only gives those controls (and background time) to an app that is
/// playing audio, so while connected this loops silence. That keeps the app,
/// and so the socket, running in the background, which keeps the controls in
/// step with the Mac. Fine for a personal build; App Review rejects background
/// audio nobody can hear (guideline 2.5.4).
@Observable
final class NowPlayingController {
    private static let skipInterval: Double = 5
    private static let minimumSilence: Duration = .seconds(1)

    /// Why the lock screen controls couldn't start; empty when fine.
    private(set) var errorMessage = ""

    @ObservationIgnored private weak var manager: WebSocketManager?
    @ObservationIgnored private var silencePlayer: AVAudioPlayer?
    @ObservationIgnored private var silenceStartedAt = ContinuousClock.now
    @ObservationIgnored private var interruptionTask: Task<Void, Never>?
    @ObservationIgnored private var commandTargets: [(MPRemoteCommand, Any)] = []

    var isActive: Bool { silencePlayer != nil }

    /// Call whenever the connection, title or playback changes.
    func update(from manager: WebSocketManager) {
        self.manager = manager

        // Kept through a dropped connection, so the lock screen can still
        // resume playback: its commands reconnect. Disconnecting clears playback.
        guard manager.connectionStatus == .connected || manager.playback != nil else {
            stop()
            return
        }

        if !isActive {
            start()
        }
        syncSilence(with: manager.playback)
        publishInfo(title: manager.currentTitle, artwork: manager.artwork, playback: manager.playback)
    }

    // MARK: - Lifecycle

    private func start() {
        do {
            // Not mixable: iOS only makes an app the Now Playing app if it
            // takes the audio session for itself. This pauses music on the phone.
            try AVAudioSession.sharedInstance().setCategory(.playback)
            try AVAudioSession.sharedInstance().setActive(true)

            let player = try AVAudioPlayer(data: Self.silentWAV)
            player.numberOfLoops = -1
            guard player.play() else {
                throw NowPlayingError.couldNotPlay
            }
            silencePlayer = player
            silenceStartedAt = .now
        } catch {
            // Without audio there are no lock screen controls, but the app
            // itself still works. Tried again on the next update.
            errorMessage = "Lock screen controls are unavailable: \(error.localizedDescription)"
            return
        }
        errorMessage = ""

        registerCommands()
        observeInterruptions()

        // If IINA is already paused, play the silence briefly anyway: iOS only
        // makes an app the Now Playing app once it has actually played.
        Task { [weak self] in
            try? await Task.sleep(for: Self.minimumSilence)
            guard let self, let manager else { return }
            syncSilence(with: manager.playback)
        }
    }

    /// iOS sets the lock screen's play/pause button from whether the app is
    /// actually playing audio, not from the reported rate, so the silence
    /// follows IINA. While it's paused, iOS suspends the app after a few seconds.
    private func syncSilence(with playback: PlaybackState?) {
        guard let player = silencePlayer else { return }
        let isIINAPlaying = playback.map { !$0.paused } ?? false

        if isIINAPlaying {
            if !player.isPlaying { player.play() }
        } else if player.isPlaying, ContinuousClock.now >= silenceStartedAt + Self.minimumSilence {
            player.pause()
        }
    }

    private func stop() {
        guard isActive else { return }

        silencePlayer?.stop()
        silencePlayer = nil
        interruptionTask?.cancel()
        interruptionTask = nil

        for (command, target) in commandTargets {
            command.removeTarget(target)
        }
        commandTargets = []

        MPNowPlayingInfoCenter.default().nowPlayingInfo = nil
        do {
            try AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
        } catch {
            // Harmless: other apps' audio just isn't told it can resume.
            print("Couldn't release the audio session: \(error)")
        }
    }

    /// A phone call or Siri stops the silence; start it again afterwards, or
    /// iOS would hand the controls to another app and suspend this one.
    private func observeInterruptions() {
        interruptionTask = Task { [weak self] in
            let notifications = NotificationCenter.default.notifications(named: AVAudioSession.interruptionNotification)
            for await notification in notifications {
                guard let rawType = notification.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt,
                      AVAudioSession.InterruptionType(rawValue: rawType) == .ended
                else { continue }
                guard let self, let manager else { continue }
                syncSilence(with: manager.playback)
            }
        }
    }

    // MARK: - Info

    private func publishInfo(title: String, artwork: UIImage?, playback: PlaybackState?) {
        var info: [String: Any] = [
            MPMediaItemPropertyTitle: title.isEmpty ? "Nothing Playing" : title,
            MPMediaItemPropertyArtist: "IINA",
            MPNowPlayingInfoPropertyMediaType: MPNowPlayingInfoMediaType.video.rawValue,
        ]

        if let artwork {
            info[MPMediaItemPropertyArtwork] = Self.makeArtwork(artwork)
        }

        if let playback {
            // iOS moves the elapsed time on by itself at this rate, as the app
            // does, so this only needs sending when something changes.
            info[MPMediaItemPropertyPlaybackDuration] = playback.duration
            info[MPNowPlayingInfoPropertyElapsedPlaybackTime] = playback.position(at: .now)
            info[MPNowPlayingInfoPropertyPlaybackRate] = playback.paused ? 0 : playback.rate
            info[MPNowPlayingInfoPropertyDefaultPlaybackRate] = 1.0
        }

        MPNowPlayingInfoCenter.default().nowPlayingInfo = info
    }

    /// MediaPlayer asks for the image on a background queue. Built here, the
    /// closure doesn't inherit the main actor, which Swift would trap on.
    private nonisolated static func makeArtwork(_ image: UIImage) -> MPMediaItemArtwork {
        MPMediaItemArtwork(boundsSize: image.size) { _ in image }
    }

    // MARK: - Commands

    private func registerCommands() {
        let center = MPRemoteCommandCenter.shared()

        center.skipForwardCommand.preferredIntervals = [NSNumber(value: Self.skipInterval)]
        center.skipBackwardCommand.preferredIntervals = [NSNumber(value: Self.skipInterval)]
        // The ±5 s skips stand in for track changes, which IINA's remote doesn't have.
        center.nextTrackCommand.isEnabled = false
        center.previousTrackCommand.isEnabled = false

        addTarget(center.togglePlayPauseCommand) { $0.togglePlayPause() }
        addTarget(center.playCommand) { $0.setPaused(false) }
        addTarget(center.pauseCommand) { $0.setPaused(true) }
        addTarget(center.skipForwardCommand) { $0.sendCommand("forward") }
        addTarget(center.skipBackwardCommand) { $0.sendCommand("backward") }
        addTarget(center.changePlaybackPositionCommand) { manager, event in
            guard let event = event as? MPChangePlaybackPositionCommandEvent else { return }
            manager.seek(to: event.positionTime)
        }
    }

    private func addTarget(_ command: MPRemoteCommand, action: @escaping @MainActor (WebSocketManager) -> Void) {
        addTarget(command) { manager, _ in action(manager) }
    }

    private func addTarget(
        _ command: MPRemoteCommand,
        action: @escaping @MainActor (WebSocketManager, MPRemoteCommandEvent) -> Void
    ) {
        command.isEnabled = true
        // MediaPlayer doesn't promise which thread handlers run on, so hop to
        // the main actor rather than assume it.
        let target = command.addTarget { [weak self] event in
            nonisolated(unsafe) let event = event
            Task { @MainActor in
                guard let self, let manager = self.manager else { return }
                action(manager, event)
                // Straight away rather than waiting on the view: resuming has
                // to restart the silence while iOS still lets a background app.
                self.update(from: manager)
            }
            return .success
        }
        commandTargets.append((command, target))
    }

    // MARK: - Silence

    /// One second of 16-bit mono silence as a WAV file, looped while connected.
    private static let silentWAV: Data = {
        let sampleRate: UInt32 = 44100
        let dataSize = sampleRate * 2
        var data = Data()
        func append<T: FixedWidthInteger>(_ value: T) {
            withUnsafeBytes(of: value.littleEndian) { data.append(contentsOf: $0) }
        }
        data.append(contentsOf: Array("RIFF".utf8))
        append(UInt32(36 + dataSize))
        data.append(contentsOf: Array("WAVEfmt ".utf8))
        append(UInt32(16)) // format chunk size
        append(UInt16(1)) // PCM
        append(UInt16(1)) // mono
        append(sampleRate)
        append(sampleRate * 2) // bytes per second
        append(UInt16(2)) // bytes per frame
        append(UInt16(16)) // bits per sample
        data.append(contentsOf: Array("data".utf8))
        append(dataSize)
        data.append(Data(count: Int(dataSize)))
        return data
    }()
}

private enum NowPlayingError: Error {
    case couldNotPlay
}
