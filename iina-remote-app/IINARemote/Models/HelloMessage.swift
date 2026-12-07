import Foundation

/// The app's first message on every connection. The plugin sends nothing
/// until it gets the right token (protocol version 4+).
struct AuthMessage: Codable {
    var type = "auth"
    let token: String
}

/// The first message on every authorized connection from plugins at protocol version 2+.
struct HelloMessage: Codable {
    let type: String
    let protocolVersion: Int
}

/// Just the `type` of a pushed message, to recognise kinds this app predates.
struct MessageEnvelope: Codable {
    let type: String?
}