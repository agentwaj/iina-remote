import Foundation

/// Pushed by the plugin (protocol version 5+): empty as soon as a new file
/// loads, then again once its artwork and IMDb rating are found.
struct DetailsUpdate: Codable {
    let type: String
    /// A base64-encoded JPEG, at most 600 px on its longest side.
    let artwork: String?
    let imdb: IMDbRating?
    /// From the IMDb match. Plugins before protocol version 6 don't send it.
    let year: Int?
}

struct IMDbRating: Codable, Equatable {
    /// Out of 10.
    let rating: Double
    let votes: Int
}
