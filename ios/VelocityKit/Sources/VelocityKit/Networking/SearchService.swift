import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif

public struct SearchQuery: Hashable, Sendable {
    public var text: String
    public var drive: String
    public var allDrives: Bool

    public init(text: String, drive: String = FolderRef.internalDrive, allDrives: Bool = true) {
        self.text = text
        self.drive = drive
        self.allDrives = allDrives
    }
}

public struct SearchHit: Hashable, Identifiable, Sendable {
    public let item: RemoteItem
    /// The text around the match, for a match inside a document.
    public let snippet: String?
    public let page: Int?
    public var id: String { item.id }
}

public enum SearchEvent: Equatable, Sendable {
    case results([SearchHit])
    case finished(truncated: Bool, failedDrives: [String])
}

/// The search protocol of server/files/search.js, apart from the socket that carries it.
enum SearchProtocol {
    struct Start: Encodable {
        let type = "start_search"
        let id: Int
        let query: String
        let drive: String
        let allDrives: Bool

        private enum CodingKeys: String, CodingKey { case type, id, query, drive, allDrives }
    }

    private struct Message: Decodable {
        let type: String
        let id: Int?
        let truncated: Bool?
        let failed: [String]?
        let message: String?
    }

    private struct Hit: Decodable {
        let name: String
        let path: String
        let type: ItemType
        let mtime: Date?
        let drive: String?
        let snippet: String?
        let page: Int?
    }

    private struct Page: Decodable { let data: [Hit] }
    private struct Single: Decodable { let data: Hit }

    static func start(_ query: SearchQuery, id: Int) throws -> String {
        let start = Start(id: id, query: query.text, drive: query.drive, allDrives: query.allDrives)
        return String(decoding: try JSONEncoder().encode(start), as: UTF8.self)
    }

    /// Nil for messages of an earlier search, or kinds this version doesn't know.
    static func event(from data: Data, id: Int, drive: String) throws -> SearchEvent? {
        let decoder = ServerJSON.decoder()
        guard let message = try? decoder.decode(Message.self, from: data) else { throw VelocityError.invalidResponse }
        // Servers from before searches had ids don't echo one.
        if let echoed = message.id, echoed != id { return nil }
        switch message.type {
        case "search_results":
            return .results(try decoder.decode(Page.self, from: data).data.map { hit($0, drive) })
        case "search_result":
            return .results([hit(try decoder.decode(Single.self, from: data).data, drive)])
        case "search_complete":
            return .finished(truncated: message.truncated ?? false, failedDrives: message.failed ?? [])
        case "search_error":
            throw VelocityError.operationFailed(message: message.message ?? "The search failed.")
        default:
            return nil
        }
    }

    private static func hit(_ hit: Hit, _ drive: String) -> SearchHit {
        let folder = FolderRef(drive: hit.drive ?? drive, path: hit.path)
        return SearchHit(item: RemoteItem(name: hit.name, type: hit.type, folder: folder, modified: hit.mtime),
                         snippet: hit.snippet, page: hit.page)
    }
}

/// A text-message socket; the seam tests replace.
public protocol TextSocket: Sendable {
    func send(_ text: String) async throws
    func receive() async throws -> Data
    func close()
}

public final class SearchService: Sendable {
    public typealias Connector = @Sendable (URLRequest) -> TextSocket

    private let client: VelocityClient
    private let connect: Connector

    public init(client: VelocityClient, connect: @escaping Connector = { URLSessionTextSocket(request: $0) }) {
        self.client = client
        self.connect = connect
    }

    /// Runs one search on its own connection. Ending the iteration closes it, which stops the
    /// search on the server.
    public func search(_ query: SearchQuery) -> AsyncThrowingStream<SearchEvent, Error> {
        AsyncThrowingStream { continuation in
            let task = Task {
                do {
                    let ticket = try await client.searchTicket()
                    var request = client.request("GET", "/")
                    request.url = client.server.webSocketURL("/" + (ticket.map { "?ticket=\(RemotePath.percentEncode($0))" } ?? ""))
                    let socket = connect(request)
                    defer { socket.close() }
                    try await withTaskCancellationHandler {
                        try await socket.send(SearchProtocol.start(query, id: 1))
                        while true {
                            guard let event = try SearchProtocol.event(from: await socket.receive(), id: 1, drive: query.drive) else { continue }
                            continuation.yield(event)
                            if case .finished = event { return }
                        }
                    } onCancel: {
                        socket.close()
                    }
                    continuation.finish()
                } catch {
                    continuation.finish(throwing: Task.isCancelled ? CancellationError() : VelocityError.from(error))
                }
            }
            continuation.onTermination = { _ in task.cancel() }
        }
    }
}

public final class URLSessionTextSocket: TextSocket {
    private let session: URLSession
    private let task: URLSessionWebSocketTask

    public init(request: URLRequest) {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.httpCookieStorage = nil
        configuration.httpShouldSetCookies = false
        session = URLSession(configuration: configuration)
        task = session.webSocketTask(with: request)
        task.maximumMessageSize = 8 * 1024 * 1024
        task.resume()
    }

    deinit { session.invalidateAndCancel() }

    public func send(_ text: String) async throws { try await task.send(.string(text)) }

    public func receive() async throws -> Data {
        switch try await task.receive() {
        case .string(let text): return Data(text.utf8)
        case .data(let data): return data
        @unknown default: throw VelocityError.invalidResponse
        }
    }

    public func close() { task.cancel(with: .normalClosure, reason: nil) }
}
