import SwiftUI

/// The connected screen, laid out like iOS's own Now Playing: artwork, title,
/// scrubber, transport controls, then secondary controls along the bottom.
struct NowPlayingView: View {
    let title: String
    let artwork: UIImage?
    let imdbRating: IMDbRating?
    let releaseYear: Int?
    let playback: PlaybackState?
    let subtitleTracks: [SubtitleTrack]
    let currentSubtitleId: Int
    /// false while reconnecting after the app was in the background.
    let isEnabled: Bool
    let notice: String
    let onTogglePlayPause: () -> Void
    let onForward: () -> Void
    let onBackward: () -> Void
    let onScrub: (Double) -> Void
    let onSeek: (Double) -> Void
    let onSelectSubtitle: @MainActor (Int) -> Void
    let onSubtitleSmaller: () -> Void
    let onSubtitleLarger: () -> Void

    private var isPaused: Bool { playback?.paused ?? true }
    /// Commands need playback info: without it there's nothing loaded to control.
    private var canControl: Bool { isEnabled && playback != nil }

    var body: some View {
        VStack(spacing: 0) {
            if !notice.isEmpty {
                NoticeBanner(text: notice)
            }

            artworkView
                .padding(.top, 16)
                .padding(.bottom, 24)

            VStack(alignment: .leading, spacing: 4) {
                Text(title.isEmpty ? "Nothing Playing" : title)
                    .font(.title3.bold())
                    .lineLimit(2)
                Text(secondaryLine)
                    .font(.body)
                    .foregroundStyle(.secondary)
            }
            .frame(maxWidth: .infinity, alignment: .leading)

            PlaybackScrubber(
                playback: playback,
                isEnabled: isEnabled,
                onScrub: onScrub,
                onSeek: onSeek
            )
            .padding(.top, 20)

            HStack {
                TransportButton(icon: "gobackward.5", size: 30, label: "Back 5 Seconds", action: onBackward)
                Spacer()
                TransportButton(
                    icon: isPaused ? "play.fill" : "pause.fill",
                    size: 48,
                    label: isPaused ? "Play" : "Pause",
                    action: onTogglePlayPause
                )
                Spacer()
                TransportButton(icon: "goforward.5", size: 30, label: "Forward 5 Seconds", action: onForward)
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 24)
            .disabled(!canControl)

            SubtitleMenu(
                tracks: subtitleTracks,
                currentId: currentSubtitleId,
                isEnabled: isEnabled,
                onSelect: onSelectSubtitle,
                onSmaller: onSubtitleSmaller,
                onLarger: onSubtitleLarger
            )
        }
        .padding(.horizontal, 28)
        .padding(.bottom, 16)
        .frame(maxWidth: 500)
    }

    /// Where Music puts the artist: here, the year and IMDb rating, else
    /// just where it's playing.
    private var secondaryLine: String {
        guard isEnabled else { return "Reconnecting…" }
        var parts: [String] = []
        // Not formatted as a number, which would add a thousands separator.
        if let releaseYear { parts.append(String(releaseYear)) }
        if let imdbRating {
            parts.append("IMDb \(imdbRating.rating.formatted(.number.precision(.fractionLength(1))))")
        }
        return parts.isEmpty ? "IINA" : parts.joined(separator: " · ")
    }

    /// The poster, as large as the space above the controls allows, else a
    /// stand-in as Music has for songs without artwork. The area takes all
    /// the leftover height either way, so the controls don't move when one
    /// replaces the other, and it gives way first when the screen is short.
    private var artworkView: some View {
        Group {
            if let artwork {
                Image(uiImage: artwork)
                    .resizable()
                    .aspectRatio(contentMode: .fit)
                    .clipShape(.rect(cornerRadius: 20))
            } else {
                RoundedRectangle(cornerRadius: 20)
                    .fill(.white.opacity(0.08))
                    .overlay {
                        Image(systemName: "film")
                            .font(.system(size: 72, weight: .light))
                            .foregroundStyle(.tertiary)
                    }
                    .aspectRatio(1, contentMode: .fit)
                    .frame(maxWidth: 320)
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .layoutPriority(-1)
        .accessibilityHidden(true)
    }
}

private struct TransportButton: View {
    let icon: String
    let size: CGFloat
    let label: String
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            Image(systemName: icon)
                .font(.system(size: size))
                .contentTransition(.symbolEffect(.replace))
                .frame(width: 80, height: 80)
        }
        .buttonStyle(TransportButtonStyle())
        .accessibilityLabel(label)
    }
}

/// Plain glyphs with a soft circle behind them while pressed, like Music's.
private struct TransportButtonStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        StyledLabel(configuration: configuration)
    }

    private struct StyledLabel: View {
        let configuration: Configuration
        @Environment(\.isEnabled) private var isEnabled

        var body: some View {
            configuration.label
                .foregroundStyle(isEnabled ? .primary : .tertiary)
                .background(Circle().fill(.white.opacity(configuration.isPressed ? 0.15 : 0)))
                .scaleEffect(configuration.isPressed ? 0.9 : 1)
                .animation(.spring(duration: 0.2), value: configuration.isPressed)
        }
    }
}

private struct SubtitleMenu: View {
    let tracks: [SubtitleTrack]
    let currentId: Int
    let isEnabled: Bool
    let onSelect: @MainActor (Int) -> Void
    let onSmaller: () -> Void
    let onLarger: () -> Void

    private var label: String {
        if tracks.isEmpty { return "No Subtitles" }
        return tracks.first { $0.id == currentId }?.title ?? "Subtitles Off"
    }

    var body: some View {
        Menu {
            Section("Subtitles") {
                // The selection mirrors what IINA reports back, so it stays
                // correct when subtitles are also changed from the Mac.
                Picker("Subtitles", selection: Binding(get: { currentId }, set: onSelect)) {
                    Text("Off").tag(0)
                    ForEach(tracks) { track in
                        Text(track.title).tag(track.id)
                    }
                }
            }

            Section("Size") {
                ControlGroup {
                    Button("Smaller", systemImage: "textformat.size.smaller", action: onSmaller)
                    Button("Larger", systemImage: "textformat.size.larger", action: onLarger)
                }
                .disabled(currentId == 0)
            }
            // Stay open so the size can be stepped more than once.
            .menuActionDismissBehavior(.disabled)
        } label: {
            Label(label, systemImage: currentId == 0 ? "captions.bubble" : "captions.bubble.fill")
                .font(.subheadline.weight(.medium))
                .lineLimit(1)
        }
        .buttonStyle(.glass)
        .disabled(!isEnabled || tracks.isEmpty)
    }
}

#Preview {
    let tracks = [SubtitleTrack(id: 1, title: "English [eng]"), SubtitleTrack(id: 2, title: "Signs & Songs [eng]")]
    let playback = PlaybackState(paused: false, position: 1261, duration: 2880, rate: 1, updatedAt: .now)

    NavigationStack {
        NowPlayingView(
            title: "Big Buck Bunny.mkv",
            artwork: nil,
            imdbRating: IMDbRating(rating: 6.4, votes: 52_000),
            releaseYear: 2008,
            playback: playback,
            subtitleTracks: tracks,
            currentSubtitleId: 1,
            isEnabled: true,
            notice: "",
            onTogglePlayPause: {}, onForward: {}, onBackward: {},
            onScrub: { _ in }, onSeek: { _ in },
            onSelectSubtitle: { _ in }, onSubtitleSmaller: {}, onSubtitleLarger: {}
        )
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(AuroraBackground())
    }
    .preferredColorScheme(.dark)
}
