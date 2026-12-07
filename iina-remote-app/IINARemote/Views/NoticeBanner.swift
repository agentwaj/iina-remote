import SwiftUI

/// The one way the app shows something gone wrong, on every screen.
struct NoticeBanner: View {
    let text: String

    var body: some View {
        Label(text, systemImage: "exclamationmark.triangle.fill")
            .font(.footnote)
            .foregroundStyle(.yellow)
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(12)
            .background(.yellow.opacity(0.15), in: .rect(cornerRadius: 12))
    }
}

#Preview {
    NoticeBanner(text: "The IINA plugin is out of date. Update it and restart IINA.")
        .padding()
        .preferredColorScheme(.dark)
}
