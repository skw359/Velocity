import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif

public enum VelocityError: Error, Equatable, Sendable {
    /// The session is gone (idle for a week, signed out elsewhere, password changed, suspended).
    case sessionExpired
    case invalidCredentials
    case tooManyAttempts
    /// An action this account may not do, or one the server turned down with a reason.
    case refused(code: String, message: String)
    case insufficientStorage(message: String)
    case notFound(message: String)
    case conflict(message: String)
    case uploadOutOfOrder(offset: Int64)
    /// The route doesn't exist: the server is older than this feature.
    case unsupported
    case notVelocity
    case noSessionCookie
    case redirected(to: String)
    case server(status: Int, message: String)
    case operationFailed(message: String)
    case offline
    case unreachable(message: String)
    case untrustedCertificate
    case invalidResponse
    case incompleteDownload
}

extension VelocityError: LocalizedError {
    public var errorDescription: String? {
        switch self {
        case .sessionExpired: return "Your session has ended. Sign in again."
        case .invalidCredentials: return "That username or password isn’t right."
        case .tooManyAttempts: return "Too many attempts. Try again in a few minutes."
        case .refused(_, let message), .insufficientStorage(let message), .notFound(let message),
             .conflict(let message), .server(_, let message), .operationFailed(let message), .unreachable(let message):
            return message
        case .uploadOutOfOrder: return "The upload needs to go back to an earlier part."
        case .unsupported: return "This server’s version of Velocity doesn’t have this feature."
        case .notVelocity: return "There’s a server at that address, but it isn’t Velocity."
        case .noSessionCookie:
            return "The server accepted your password but didn’t start a session. If it sets VELOCITY_SECURE_COOKIES=true, it can only be used over HTTPS."
        case .redirected(let target): return "The server sent the request on to \(target), which wasn’t followed."
        case .offline: return "You’re offline."
        case .untrustedCertificate:
            return "This server’s certificate isn’t trusted. If you use your own certificate authority, install and trust its profile in Settings first."
        case .invalidResponse: return "The server’s answer couldn’t be read."
        case .incompleteDownload: return "The download stopped before the whole file arrived."
        }
    }

    /// Worth trying again without the user changing anything.
    public var isTransient: Bool {
        switch self {
        case .offline, .unreachable, .incompleteDownload: return true
        case .server(let status, _): return status >= 500 || status == 423
        default: return false
        }
    }

    public var isConnectivity: Bool {
        switch self {
        case .offline, .unreachable: return true
        default: return false
        }
    }
}

extension VelocityError {
    private struct Body: Decodable {
        let error: String?
        let message: String?
        let detail: String?
        let offset: Int64?
    }

    /// Maps an error status to what it means for this server. A bare "Forbidden" is what
    /// `requireLogin` sends when the session is gone; any other 403 refuses only this action.
    static func from(status: Int, headers: [String: String] = [:], body data: Data) -> VelocityError {
        let body = try? JSONDecoder().decode(Body.self, from: data)
        let text = plainText(data)
        let message = body?.detail ?? body?.message ?? text

        switch status {
        case 300..<400:
            let target = headers["location"] ?? ""
            return isSignInRedirect(target) ? .sessionExpired : .redirected(to: target.isEmpty ? "another address" : target)
        case 401:
            if let code = body?.error { return .refused(code: code, message: message ?? "That password isn’t right.") }
            return .server(status: 401, message: "Something in front of the server is asking for its own sign-in.")
        case 403:
            if let code = body?.error { return .refused(code: code, message: message ?? "Your account can’t do that.") }
            if data.isEmpty || text == "Forbidden" { return .sessionExpired }
            guard let text else { return .server(status: 403, message: "Something in front of the server blocked the request.") }
            return .refused(code: "forbidden", message: text)
        case 404:
            if body?.error == "not_found", body?.message == nil { return .unsupported }
            return .notFound(message: message ?? "That item no longer exists.")
        case 409:
            if let offset = body?.offset { return .uploadOutOfOrder(offset: offset) }
            return .conflict(message: message ?? "Something with that name already exists.")
        case 413: return .server(status: 413, message: "That’s larger than the server, or a proxy in front of it, accepts.")
        case 423: return .server(status: 423, message: message ?? "That file is in use. Try again in a moment.")
        case 429: return .tooManyAttempts
        case 507: return .insufficientStorage(message: message ?? "There isn’t enough space on that drive.")
        case 502, 503, 504: return .server(status: status, message: "The server isn’t responding right now.")
        default: return .server(status: status, message: message ?? "The server reported an error (\(status)).")
        }
    }

    static func isSignInRedirect(_ location: String) -> Bool {
        guard !location.isEmpty, let path = URLComponents(string: location)?.path else { return false }
        return path.isEmpty || path == "/"
    }

    /// Short plain-text error bodies are written for people; HTML from a proxy isn't.
    private static func plainText(_ data: Data) -> String? {
        guard data.count <= 2000, let text = String(data: data, encoding: .utf8)?
            .trimmingCharacters(in: .whitespacesAndNewlines), !text.isEmpty,
            !text.hasPrefix("<"), !text.hasPrefix("{") else { return nil }
        return text
    }

    public static func from(_ error: Error) -> Error {
        if error is CancellationError || error is VelocityError { return error }
        guard let error = error as? URLError else { return error }
        switch error.code {
        case .cancelled: return CancellationError()
        case .notConnectedToInternet, .dataNotAllowed, .internationalRoamingOff: return VelocityError.offline
        case .serverCertificateUntrusted, .serverCertificateHasBadDate, .serverCertificateNotYetValid, .serverCertificateHasUnknownRoot:
            return VelocityError.untrustedCertificate
        case .cannotFindHost, .dnsLookupFailed:
            return VelocityError.unreachable(message: "No server was found at that address. Check the spelling, and that you’re on the right network or VPN.")
        case .cannotConnectToHost:
            return VelocityError.unreachable(message: "Nothing answered at that address. Check that Velocity is running and the port is right.")
        case .timedOut:
            return VelocityError.unreachable(message: "The server took too long to answer.")
        case .secureConnectionFailed:
            return VelocityError.unreachable(message: "A secure connection couldn’t be made. The server may only speak plain HTTP on that port.")
        case .appTransportSecurityRequiresSecureConnection:
            return VelocityError.unreachable(message: "iOS blocked an unencrypted connection to that address. Use HTTPS, an IP address or a .local name.")
        default:
            return VelocityError.unreachable(message: "The connection to the server was lost.")
        }
    }
}
