import Foundation

struct RemoteCommand: Codable {
    let command: String
    let token: String
    /// Only for "setSubtitle". 0 turns subtitles off.
    var subtitleId: Int? = nil
    /// Only for "seekTo", in seconds from the start.
    var position: Double? = nil
    /// Only for "seekTo". false seeks to the nearest keyframe, which is faster.
    var exact: Bool? = nil
}