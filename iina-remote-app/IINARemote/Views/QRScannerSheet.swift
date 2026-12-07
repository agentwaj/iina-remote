import SwiftUI

struct QRScannerSheet: View {
    let scanner: QRScannerManager
    let onCancel: () -> Void
    let onConnect: (ConnectionData) -> Void

    @State private var hasConnected = false

    var body: some View {
        NavigationStack {
            ZStack {
                Color.black
                    .ignoresSafeArea()

                if scanner.isScanning {
                    QRScannerView(scanner: scanner)
                        .ignoresSafeArea()
                } else {
                    VStack(spacing: 20) {
                        ProgressView("Starting camera...")
                            .progressViewStyle(.circular)
                            .tint(.white)
                            .foregroundStyle(.white)
                    }
                }

                VStack {
                    Spacer()

                    if !scanner.scanningError.isEmpty {
                        NoticeBanner(text: scanner.scanningError)
                            .padding()
                    }

                    if scanner.isScanning {
                        VStack(spacing: 20) {
                            RoundedRectangle(cornerRadius: 20)
                                .stroke(.white, lineWidth: 3)
                                .frame(width: 250, height: 250)

                            Text("Point at the QR code in IINA")
                                .font(.subheadline)
                                .padding(.horizontal, 16)
                                .padding(.vertical, 10)
                                .background(.ultraThinMaterial, in: .capsule)
                        }
                    }

                    Spacer()
                }
            }
            .navigationTitle("Scan QR Code")
            .navigationBarTitleDisplayMode(.inline)
            .preferredColorScheme(.dark)
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button("Cancel", role: .cancel) {
                        scanner.stopScanning()
                        onCancel()
                    }
                }
            }
        }
        .onChange(of: scanner.connectionData) { _, connectionData in
            if let connectionData = connectionData, !hasConnected {
                hasConnected = true
                onConnect(connectionData)
            }
        }
        .onAppear {
            hasConnected = false
            scanner.connectionData = nil
            scanner.scanningError = ""

            Task {
                _ = await scanner.startScanning()
            }
        }
        .onDisappear {
            scanner.stopScanning()
        }
    }
}

#Preview {
    QRScannerSheet(scanner: .init(), onCancel: {}, onConnect: { _ in })
}
