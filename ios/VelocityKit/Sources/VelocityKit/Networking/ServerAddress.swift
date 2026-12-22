import Foundation

public enum ServerAddressError: Error, Equatable, Sendable {
    case empty
    case malformed
    case unsupportedScheme(String)
    case insecurePublicHost(String)
    case insecureNotAllowed(String)

    public var message: String {
        switch self {
        case .empty: return "Enter your server’s address."
        case .malformed: return "That doesn’t look like a server address. Try something like https://velocity.example.com."
        case .unsupportedScheme(let scheme): return "“\(scheme)” addresses aren’t supported. Use https://."
        case .insecurePublicHost(let host):
            return "\(host) isn’t a local address, so it needs HTTPS. Put Velocity behind a proxy such as Caddy, or use Tailscale."
        case .insecureNotAllowed(let host):
            return "\(host) would be reached without encryption. Turn on “Allow unencrypted local connection” if you trust this network."
        }
    }
}

/// The origin of one Velocity server. Velocity is always served from the root of its host, so a
/// path in what the user pasted (`/app`, a share link) is dropped.
public struct ServerAddress: Hashable, Codable, Sendable {
    public let scheme: String
    public let host: String
    public let port: Int?

    public static let defaultPort = 3000

    public var isSecure: Bool { scheme == "https" }
    public var isIPv6: Bool { host.contains(":") }

    public var origin: String {
        let shownHost = isIPv6 ? "[\(host)]" : host
        return "\(scheme)://\(shownHost)" + (port.map { ":\($0)" } ?? "")
    }

    public var displayName: String {
        (isIPv6 ? "[\(host)]" : host) + (port.map { ":\($0)" } ?? "")
    }

    public init(scheme: String, host: String, port: Int? = nil) {
        self.scheme = scheme.lowercased()
        self.host = host.lowercased()
        let standard = self.scheme == "https" ? 443 : 80
        self.port = port == standard ? nil : port
    }

    /// `pathAndQuery` must already be percent-encoded and start with `/`.
    public func url(_ pathAndQuery: String) -> URL {
        guard let url = URL(string: origin + pathAndQuery) else {
            preconditionFailure("Unencoded request path")
        }
        return url
    }

    public func webSocketURL(_ pathAndQuery: String) -> URL {
        let socketScheme = isSecure ? "wss" : "ws"
        guard let url = URL(string: socketScheme + origin.dropFirst(scheme.count) + pathAndQuery) else {
            preconditionFailure("Unencoded request path")
        }
        return url
    }

    /// Whether `url` belongs to this server; only then may it carry the session.
    public func owns(_ url: URL?) -> Bool {
        guard let url, let host = url.host else { return false }
        let bare = host.trimmingCharacters(in: CharacterSet(charactersIn: "[]"))
        return ServerAddress(scheme: url.scheme ?? "", host: bare, port: url.port) == self
    }

    /// The addresses to try for what the user typed, best first. HTTPS is always tried first when
    /// no scheme was given; plain HTTP only for a local host and only with the user's consent.
    public static func candidates(for input: String, allowInsecureLocal: Bool) throws -> [ServerAddress] {
        let text = input.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else { throw ServerAddressError.empty }

        var scheme: String?
        var rest = text
        if let range = text.range(of: "://") {
            scheme = text[..<range.lowerBound].lowercased()
            rest = String(text[range.upperBound...])
        }
        if let scheme, scheme != "https", scheme != "http" { throw ServerAddressError.unsupportedScheme(scheme) }
        // "http//nas": the colon was left out.
        if scheme == nil, rest.contains("//") { throw ServerAddressError.malformed }

        // A bare IPv6 address has no brackets to tell its colons from a port's.
        if !rest.hasPrefix("["), rest.filter({ $0 == ":" }).count > 1 {
            let end = rest.firstIndex(where: { "/?#".contains($0) }) ?? rest.endIndex
            rest = "[\(rest[..<end])]"
        }

        guard let components = URLComponents(string: "\(scheme ?? "https")://\(rest)"),
              components.user == nil, components.password == nil,
              let rawHost = components.host, !rawHost.isEmpty else { throw ServerAddressError.malformed }
        let host = rawHost.trimmingCharacters(in: CharacterSet(charactersIn: "[]")).lowercased()
        guard isPlausible(host: host), components.port.map({ (1...65535).contains($0) }) ?? true else {
            throw ServerAddressError.malformed
        }

        let local = LocalNetwork.contains(host: host)
        if scheme == "http" {
            guard local else { throw ServerAddressError.insecurePublicHost(host) }
            guard allowInsecureLocal else { throw ServerAddressError.insecureNotAllowed(host) }
            return [ServerAddress(scheme: "http", host: host, port: components.port)]
        }
        var result = [ServerAddress(scheme: "https", host: host, port: components.port)]
        if scheme == nil, local, allowInsecureLocal {
            result.append(ServerAddress(scheme: "http", host: host, port: components.port ?? defaultPort))
        }
        return result
    }

    private static func isPlausible(host: String) -> Bool {
        if host.contains(":") { return host.allSatisfy { $0.isHexDigit || $0 == ":" || $0 == "." } }
        guard host.utf8.count <= 253 else { return false }
        return host.split(separator: ".", omittingEmptySubsequences: false).allSatisfy { label in
            !label.isEmpty && label.count <= 63 && !label.hasPrefix("-") && !label.hasSuffix("-")
                && label.unicodeScalars.allSatisfy { $0.value > 127 || CharacterSet.alphanumerics.contains($0) || $0 == "-" || $0 == "_" }
        }
    }
}

/// Hosts that may be reached over plain HTTP. Info.plist's App Transport Security exceptions
/// cover the same set, so a host accepted here is one iOS will connect to.
public enum LocalNetwork {
    public static func contains(host: String) -> Bool {
        if host.contains(":") { return isLocalIPv6(host) }
        if let octets = ipv4(host) { return isLocalIPv4(octets) }
        return !host.contains(".") || host.hasSuffix(".local")
    }

    static func ipv4(_ host: String) -> [Int]? {
        let parts = host.split(separator: ".", omittingEmptySubsequences: false)
        guard parts.count == 4 else { return nil }
        let octets = parts.compactMap { part in part.allSatisfy(\.isNumber) ? Int(part) : nil }
        return octets.count == 4 && octets.allSatisfy { (0...255).contains($0) } ? octets : nil
    }

    private static func isLocalIPv4(_ o: [Int]) -> Bool {
        switch (o[0], o[1]) {
        case (10, _), (127, _), (192, 168), (169, 254): return true
        case (172, 16...31): return true
        case (100, 64...127): return true // carrier-grade NAT, which Tailscale uses
        default: return false
        }
    }

    private static func isLocalIPv6(_ host: String) -> Bool {
        let first = host.split(separator: ":", omittingEmptySubsequences: false).first.map(String.init) ?? ""
        if host == "::1" { return true }
        guard let value = Int(first, radix: 16) else { return false }
        return (0xfc00...0xfdff).contains(value) || (0xfe80...0xfebf).contains(value)
    }
}
