import SwiftUI

/// Shown until connected: what to do, and the one button to do it.
struct ConnectView: View {
    let isConnecting: Bool
    let notice: String
    let onScan: () -> Void

    var body: some View {
        VStack(spacing: 24) {
            Spacer()

            Image(systemName: "play.tv")
                .font(.system(size: 64, weight: .light))
                .foregroundStyle(.secondary)

            VStack(spacing: 8) {
                Text("Connect to IINA")
                    .font(.title2.bold())
                Text("In IINA on your Mac, press Q to show a QR code, then scan it. Your phone and Mac need to be on the same Wi‑Fi.")
                    .font(.callout)
                    .foregroundStyle(.secondary)
                    .multilineTextAlignment(.center)
            }

            if !notice.isEmpty {
                NoticeBanner(text: notice)
            }

            Spacer()

            Button(action: onScan) {
                Group {
                    if isConnecting {
                        HStack(spacing: 8) {
                            ProgressView()
                            Text("Connecting…")
                        }
                    } else {
                        Label("Scan QR Code", systemImage: "qrcode.viewfinder")
                    }
                }
                .font(.headline)
                .frame(maxWidth: .infinity)
                .padding(.vertical, 6)
            }
            .buttonStyle(.glassProminent)
            .controlSize(.large)
            .disabled(isConnecting)
        }
        .padding(28)
        .frame(maxWidth: 500)
    }
}

#Preview {
    ConnectView(isConnecting: false, notice: "", onScan: {})
        .background(AuroraBackground())
        .preferredColorScheme(.dark)
}

#Preview("Connecting") {
    ConnectView(isConnecting: true, notice: "", onScan: {})
        .background(AuroraBackground())
        .preferredColorScheme(.dark)
}

#Preview("Error") {
    ConnectView(isConnecting: false, notice: "Connection timeout - make sure IINA server is running and reachable", onScan: {})
        .background(AuroraBackground())
        .preferredColorScheme(.dark)
}
