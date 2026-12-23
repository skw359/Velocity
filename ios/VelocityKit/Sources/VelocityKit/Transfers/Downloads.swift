import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif

public struct DownloadRecord: Codable, Hashable, Identifiable, Sendable {
    public enum Purpose: String, Codable, Sendable {
        /// Into the app's folder in Files, for the user to do as they like with.
        case files
        /// Into the offline library, tied to the server's file.
        case offline
    }

    public enum State: String, Codable, Sendable {
        case waiting, downloading, failed, done
        public var isUnfinished: Bool { self != .done }
    }

    public let id: UUID
    /// One file or folder, or several that arrive as one zip.
    public let items: [RemoteItem]
    public let purpose: Purpose
    public var state: State
    public var received: Int64
    public var message: String?
    public var savedName: String?
    public var finishedAt: Date?

    public init(id: UUID = UUID(), items: [RemoteItem], purpose: Purpose, state: State = .waiting) {
        self.id = id
        self.items = items
        self.purpose = purpose
        self.state = state
        received = 0
    }

    /// Zips are made as they are sent, so their size isn't known until they end.
    public var isZip: Bool { items.count != 1 || items[0].isFolder }
    public var expectedSize: Int64? { isZip ? nil : items[0].size }
    public var fraction: Double? { expectedSize.map { $0 > 0 ? min(1, Double(received) / Double($0)) : 0 } }

    public var name: String {
        guard items.count == 1 else { return "Velocity \(items.count) items.zip" }
        return items[0].isFolder ? items[0].name + ".zip" : items[0].name
    }
}

public enum DownloadCheck {
    /// A background session follows redirects by itself, so where the answer came from has to be
    /// looked at afterwards: the sign-in page would otherwise be saved as the file.
    public static func problem(with response: HTTPURLResponse, for request: URLRequest, body: () -> Data) -> VelocityError? {
        if let asked = request.url, let answered = response.url, answered.path != asked.path || answered.host != asked.host {
            guard answered.host == asked.host else { return .redirected(to: answered.host ?? "another server") }
            return .sessionExpired
        }
        guard !(200..<300).contains(response.statusCode) else { return nil }
        return VelocityError.from(status: response.statusCode,
                                  headers: ["location": response.value(forHTTPHeaderField: "Location") ?? ""], body: body())
    }
}
