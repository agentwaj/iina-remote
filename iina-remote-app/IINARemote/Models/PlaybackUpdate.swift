import Foundation

/// Pushed by the plugin when playback starts or stops advancing, or jumps.
struct PlaybackUpdate: Codable {
    let type: String
    /// The pause button's state: whether the user paused.
    let paused: Bool
    /// Seconds. 0 when nothing is loaded.
    let position: Double
    let duration: Double
    /// Seconds of video per second: 0 while paused, buffering or idle.
    let rate: Double
}

/// What the app knows about playback on the Mac. The plugin only reports
/// changes, so the position in between is worked out from when it was last
/// known and how fast it's moving.
struct PlaybackState: Equatable {
    var paused: Bool
    var position: Double
    var duration: Double
    var rate: Double
    var updatedAt: Date

    func position(at date: Date) -> Double {
        let advanced = position + rate * date.timeIntervalSince(updatedAt)
        return min(max(advanced, 0), duration)
    }
}
