import SwiftUI

/// A progress bar you drag to seek, modelled on the one in iOS's own Now
/// Playing controls: dragging moves the position relative to where it was
/// (touching doesn't jump), the bar thickens while held, stretches when pulled
/// past either end, and the times follow the finger.
struct PlaybackScrubber: View {
    let playback: PlaybackState?
    let isEnabled: Bool
    /// Called repeatedly while dragging.
    let onScrub: (Double) -> Void
    /// Called once, where the drag ends.
    let onSeek: (Double) -> Void

    /// Set while dragging; shown instead of the reported position.
    @State private var scrubPosition: Double?
    @State private var dragStartPosition: Double = 0
    /// Points the finger has pulled past an end: negative before the start.
    @State private var overshoot: CGFloat = 0

    private static let barHeight: CGFloat = 7
    private static let scrubbingBarHeight: CGFloat = 12
    /// Taller than the bar so it's easy to grab.
    private static let touchHeight: CGFloat = 32
    private static let accessibilityStep: Double = 10

    private var duration: Double { playback?.duration ?? 0 }
    private var canScrub: Bool { isEnabled && duration > 0 }
    private var isScrubbing: Bool { scrubPosition != nil }
    private var isAdvancing: Bool { isEnabled && !isScrubbing && (playback?.rate ?? 0) > 0 }

    var body: some View {
        // Redraws every frame only while the position is actually moving.
        TimelineView(.animation(minimumInterval: nil, paused: !isAdvancing)) { context in
            let position = scrubPosition ?? playback?.position(at: context.date) ?? 0

            VStack(spacing: 0) {
                bar(position: position)
                    .frame(height: Self.touchHeight)
                times(position: position)
            }
        }
        .disabled(!canScrub)
        .animation(.spring(duration: 0.3), value: isScrubbing)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("Playback position")
        .accessibilityValue(accessibilityValue)
        .accessibilityAdjustableAction { direction in
            guard canScrub, let playback else { return }
            let current = playback.position(at: .now)
            switch direction {
            case .increment: onSeek(min(current + Self.accessibilityStep, duration))
            case .decrement: onSeek(max(current - Self.accessibilityStep, 0))
            @unknown default: break
            }
        }
    }

    private func bar(position: Double) -> some View {
        GeometryReader { geometry in
            let width = geometry.size.width
            let fraction = duration > 0 ? position / duration : 0

            ZStack(alignment: .leading) {
                Rectangle()
                    .fill(.primary.opacity(0.2))
                Rectangle()
                    .fill(.primary.opacity(isScrubbing ? 1 : 0.7))
                    .frame(width: width * fraction)
            }
            .frame(height: isScrubbing ? Self.scrubbingBarHeight : Self.barHeight)
            .clipShape(.capsule)
            .scaleEffect(
                x: 1 + rubberBand(overshoot) / max(width, 1),
                anchor: overshoot < 0 ? .trailing : .leading
            )
            .frame(maxHeight: .infinity)
            .contentShape(.rect)
            .gesture(dragGesture(width: width))
        }
    }

    private func times(position: Double) -> some View {
        let showHours = duration >= 3600
        let elapsed = Int(position)
        let remaining = max(Int(duration) - elapsed, 0)

        return HStack {
            Text(Self.format(elapsed, showHours: showHours))
            Spacer()
            Text(duration > 0 ? "-" + Self.format(remaining, showHours: showHours) : "--:--")
        }
        .font(.caption.monospacedDigit())
        .foregroundStyle(isScrubbing ? .primary : .secondary)
    }

    private func dragGesture(width: CGFloat) -> some Gesture {
        // minimumDistance 0 so the bar thickens as soon as it's touched.
        DragGesture(minimumDistance: 0)
            .onChanged { value in
                if scrubPosition == nil {
                    dragStartPosition = playback?.position(at: .now) ?? 0
                }
                let target = dragStartPosition + Double(value.translation.width / width) * duration
                let clamped = min(max(target, 0), duration)
                overshoot = CGFloat((target - clamped) / duration) * width
                scrubPosition = clamped

                // A touch that hasn't moved yet isn't a seek.
                if value.translation.width != 0 {
                    onScrub(clamped)
                }
            }
            .onEnded { value in
                if let scrubPosition, value.translation.width != 0 {
                    onSeek(scrubPosition)
                }
                scrubPosition = nil
                withAnimation(.spring(duration: 0.3)) { overshoot = 0 }
            }
    }

    /// Gives way less and less the further it's pulled, like a scroll view's edge.
    private func rubberBand(_ distance: CGFloat) -> CGFloat {
        let limit: CGFloat = 12
        let give = limit * (1 - 1 / (abs(distance) * 0.55 / limit + 1))
        return give
    }

    private static func format(_ seconds: Int, showHours: Bool) -> String {
        let hours = seconds / 3600
        let minutes = seconds % 3600 / 60
        let secs = seconds % 60
        return showHours
            ? String(format: "%d:%02d:%02d", hours, minutes, secs)
            : String(format: "%d:%02d", minutes, secs)
    }

    private var accessibilityValue: String {
        guard let playback, duration > 0 else { return "Unavailable" }
        let style = Duration.UnitsFormatStyle(allowedUnits: [.hours, .minutes, .seconds], width: .wide)
        let elapsed = Duration.seconds(Int(playback.position(at: .now))).formatted(style)
        let total = Duration.seconds(Int(duration)).formatted(style)
        return "\(elapsed) of \(total)"
    }
}

#Preview {
    let playing = PlaybackState(paused: false, position: 61, duration: 1440, rate: 1, updatedAt: .now)
    let long = PlaybackState(paused: true, position: 4000, duration: 7300, rate: 0, updatedAt: .now)

    VStack(spacing: 30) {
        PlaybackScrubber(playback: playing, isEnabled: true, onScrub: { _ in }, onSeek: { _ in })
        PlaybackScrubber(playback: long, isEnabled: true, onScrub: { _ in }, onSeek: { _ in })
        PlaybackScrubber(playback: nil, isEnabled: false, onScrub: { _ in }, onSeek: { _ in })
    }
    .padding()
}
