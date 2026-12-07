import SwiftUI

struct ContentView: View {
    @State private var webSocketManager = WebSocketManager()
    @State private var qrScanner = QRScannerManager()
    @State private var showingScanner = false
    // Returning goes background → inactive → active, so the phase that
    // precedes .active is never .background; remember it instead.
    @State private var wasInBackground = false
    @Environment(\.scenePhase) private var scenePhase

    private var errorMessage: String {
        // Checked first: an old plugin is usually the cause of any other error.
        if webSocketManager.isPluginOutdated {
            return "The IINA plugin is out of date. Update it and restart IINA."
        }
        if !webSocketManager.errorMessage.isEmpty { return webSocketManager.errorMessage }
        // Scanner errors are about getting connected; once connected they're stale.
        if webSocketManager.connectionStatus == .connected { return "" }
        return qrScanner.scanningError
    }

    private var isConnected: Bool { webSocketManager.connectionStatus == .connected }

    /// Reconnecting after the app was in the background: stay on Now Playing
    /// rather than flashing the connect screen.
    private var showsNowPlaying: Bool {
        isConnected || (webSocketManager.connectionStatus == .connecting && webSocketManager.playback != nil)
    }

    var body: some View {
        NavigationStack {
            Group {
                if showsNowPlaying {
                    NowPlayingView(
                        title: webSocketManager.currentTitle,
                        playback: webSocketManager.playback,
                        subtitleTracks: webSocketManager.subtitleTracks,
                        currentSubtitleId: webSocketManager.currentSubtitleId,
                        isEnabled: isConnected,
                        notice: errorMessage,
                        onTogglePlayPause: { webSocketManager.togglePlayPause() },
                        onForward: { webSocketManager.sendCommand("forward") },
                        onBackward: { webSocketManager.sendCommand("backward") },
                        onScrub: { webSocketManager.previewSeek(to: $0) },
                        onSeek: { webSocketManager.seek(to: $0) },
                        onSelectSubtitle: { webSocketManager.selectSubtitle($0) },
                        onSubtitleSmaller: { webSocketManager.sendCommand("subtitleSmaller") },
                        onSubtitleLarger: { webSocketManager.sendCommand("subtitleLarger") }
                    )
                } else {
                    ConnectView(
                        isConnecting: webSocketManager.connectionStatus == .connecting,
                        notice: errorMessage,
                        onScan: { showingScanner = true }
                    )
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .background(AuroraBackground())
            .toolbar {
                if showsNowPlaying {
                    ToolbarItem(placement: .topBarTrailing) {
                        Menu("More", systemImage: "ellipsis") {
                            Button("Disconnect", systemImage: "xmark", role: .destructive) {
                                webSocketManager.disconnect()
                                qrScanner.connectionData = nil
                            }
                        }
                    }
                }
            }
        }
        // A media remote, over a dark background: dark whatever the system setting.
        .preferredColorScheme(.dark)
        .sheet(isPresented: $showingScanner) {
            QRScannerSheet(
                scanner: qrScanner,
                onCancel: { showingScanner = false },
                onConnect: { connectionData in
                    showingScanner = false
                    webSocketManager.connect(to: connectionData)
                }
            )
        }
        .onAppear {
            webSocketManager.autoConnectIfPossible()
        }
        .onChange(of: scenePhase) { _, newPhase in
            switch newPhase {
            case .background:
                wasInBackground = true
            case .active where wasInBackground:
                wasInBackground = false
                webSocketManager.autoConnectIfPossible()
            default:
                break
            }
        }
    }
}

#Preview {
    ContentView()
}
