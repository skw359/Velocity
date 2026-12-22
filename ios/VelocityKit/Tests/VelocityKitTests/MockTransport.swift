import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif
@testable import VelocityKit

struct Reply: Sendable {
    var status = 200
    var headers: [String: String] = [:]
    var body = Data()

    static func json(_ text: String, status: Int = 200, headers: [String: String] = [:]) -> Reply {
        Reply(status: status, headers: headers.merging(["Content-Type": "application/json"]) { a, _ in a }, body: Data(text.utf8))
    }

    static func text(_ text: String, status: Int) -> Reply { Reply(status: status, body: Data(text.utf8)) }
}

final class MockTransport: HTTPTransport, @unchecked Sendable {
    struct Sent: Sendable {
        let request: URLRequest
        let body: Data?
        var path: String { request.url?.path ?? "" }
        var query: String { request.url?.query ?? "" }
        func header(_ name: String) -> String? { request.value(forHTTPHeaderField: name) }
        var json: [String: Any] {
            (body.flatMap { try? JSONSerialization.jsonObject(with: $0) } as? [String: Any]) ?? [:]
        }
    }

    private let lock = NSLock()
    private var log: [Sent] = []
    private let answer: @Sendable (Sent, Int) throws -> Reply

    /// `answer` gets the request and how many came before it.
    init(_ answer: @escaping @Sendable (Sent, Int) throws -> Reply) { self.answer = answer }

    convenience init(_ reply: Reply) { self.init { _, _ in reply } }

    var sent: [Sent] { lock.withLock { log } }

    func send(_ request: URLRequest, body: Data?, onSent: ProgressHandler?, receiver: ResponseReceiver) async throws -> HTTPURLResponse {
        let sent = Sent(request: request, body: body)
        let index = lock.withLock { log.append(sent); return log.count - 1 }
        let reply = try answer(sent, index)
        let response = HTTPURLResponse(url: request.url!, statusCode: reply.status, httpVersion: "HTTP/1.1", headerFields: reply.headers)!
        try receiver.begin(response)
        if let body { onSent?(Int64(body.count)) }
        // In pieces, as a network delivers them.
        var rest = reply.body[...]
        while !rest.isEmpty {
            try receiver.receive(Data(rest.prefix(7)))
            rest = rest.dropFirst(7)
        }
        return response
    }
}

let testServer = ServerAddress(scheme: "https", host: "velocity.example.com")

func client(_ transport: MockTransport, cookie: String? = "s%3Aabc") -> VelocityClient {
    VelocityClient(server: testServer, cookie: cookie, transport: transport)
}

func temporaryFolder() throws -> URL {
    let url = FileManager.default.temporaryDirectory.appendingPathComponent("velocitykit-\(UUID().uuidString)")
    try FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
    return url
}

final class Recorder<T: Sendable>: @unchecked Sendable {
    private let lock = NSLock()
    private var stored: [T] = []
    var values: [T] { lock.withLock { stored } }
    func add(_ value: T) { lock.withLock { stored.append(value) } }
}
