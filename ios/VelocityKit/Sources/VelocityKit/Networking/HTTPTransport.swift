import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif

/// Takes a response as it arrives. Called from one queue, in order.
public protocol ResponseReceiver: AnyObject, Sendable {
    func begin(_ response: HTTPURLResponse) throws
    func receive(_ data: Data) throws
}

public typealias ProgressHandler = @Sendable (Int64) -> Void

/// The seam tests replace. Implementations must not follow redirects.
public protocol HTTPTransport: Sendable {
    func send(_ request: URLRequest, body: Data?, onSent: ProgressHandler?, receiver: ResponseReceiver) async throws -> HTTPURLResponse
}

final class DataReceiver: ResponseReceiver, @unchecked Sendable {
    private(set) var data = Data()
    func begin(_ response: HTTPURLResponse) {}
    func receive(_ chunk: Data) { data.append(chunk) }
}

/// Writes a successful body straight to disk; an error body is kept for its message.
final class FileReceiver: ResponseReceiver, @unchecked Sendable {
    private let handle: FileHandle
    private let onProgress: ProgressHandler?
    private var writes = false
    private(set) var received: Int64 = 0
    private(set) var errorBody = Data()

    init(url: URL, onProgress: ProgressHandler?) throws {
        _ = FileManager.default.createFile(atPath: url.path, contents: nil)
        handle = try FileHandle(forWritingTo: url)
        self.onProgress = onProgress
    }

    func begin(_ response: HTTPURLResponse) { writes = (200..<300).contains(response.statusCode) }

    func receive(_ chunk: Data) throws {
        guard writes else {
            if errorBody.count < 64 * 1024 { errorBody.append(chunk) }
            return
        }
        try handle.write(contentsOf: chunk)
        received += Int64(chunk.count)
        onProgress?(received)
    }

    func close() { try? handle.close() }
}

/// Splits a newline-delimited stream into lines.
final class LineReceiver: ResponseReceiver, @unchecked Sendable {
    private var pending = Data()
    private var succeeded = false
    private(set) var errorBody = Data()
    private let onLine: @Sendable (Data) throws -> Void

    init(onLine: @escaping @Sendable (Data) throws -> Void) { self.onLine = onLine }

    func begin(_ response: HTTPURLResponse) { succeeded = (200..<300).contains(response.statusCode) }

    func receive(_ chunk: Data) throws {
        guard succeeded else { errorBody.append(chunk); return }
        pending.append(chunk)
        while let newline = pending.firstIndex(of: 0x0A) {
            let line = Data(pending[pending.startIndex..<newline])
            pending = Data(pending[pending.index(after: newline)...])
            if !line.isEmpty { try onLine(line) }
        }
    }
}

public final class URLSessionTransport: HTTPTransport {
    private let session: URLSession
    private let router = TaskRouter()

    public init(allowsCellular: Bool = true) {
        // Ephemeral, with no cookie store or cache: the session cookie is attached by hand, only to
        // requests for the user's server, and responses never reach a shared cache on disk.
        let configuration = URLSessionConfiguration.ephemeral
        configuration.httpCookieStorage = nil
        configuration.httpShouldSetCookies = false
        configuration.httpCookieAcceptPolicy = .never
        configuration.urlCache = nil
        configuration.requestCachePolicy = .reloadIgnoringLocalCacheData
        configuration.allowsCellularAccess = allowsCellular
        configuration.timeoutIntervalForRequest = 60
        configuration.httpMaximumConnectionsPerHost = 6
        let queue = OperationQueue()
        queue.maxConcurrentOperationCount = 1
        session = URLSession(configuration: configuration, delegate: router, delegateQueue: queue)
    }

    deinit { session.finishTasksAndInvalidate() }

    public func send(_ request: URLRequest, body: Data?, onSent: ProgressHandler?, receiver: ResponseReceiver) async throws -> HTTPURLResponse {
        try Task.checkCancellation()
        let task = body.map { session.uploadTask(with: request, from: $0) } ?? session.dataTask(with: request)
        do {
            return try await withTaskCancellationHandler {
                try await withCheckedThrowingContinuation { continuation in
                    router.register(task, .init(receiver: receiver, onSent: onSent, continuation: continuation))
                    task.resume()
                }
            } onCancel: {
                task.cancel()
            }
        } catch {
            throw VelocityError.from(error)
        }
    }
}

private final class TaskRouter: NSObject, URLSessionDataDelegate, @unchecked Sendable {
    struct Entry {
        let receiver: ResponseReceiver
        let onSent: ProgressHandler?
        let continuation: CheckedContinuation<HTTPURLResponse, Error>
        var failure: Error?
    }

    private let lock = NSLock()
    private var entries: [Int: Entry] = [:]

    func register(_ task: URLSessionTask, _ entry: Entry) {
        lock.withLock { entries[task.taskIdentifier] = entry }
    }

    private func entry(_ task: URLSessionTask) -> Entry? {
        lock.withLock { entries[task.taskIdentifier] }
    }

    private func fail(_ task: URLSessionTask, _ error: Error) {
        lock.withLock { entries[task.taskIdentifier]?.failure = error }
        task.cancel()
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest, completionHandler: @escaping @Sendable (URLRequest?) -> Void) {
        completionHandler(nil)
    }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive response: URLResponse,
                    completionHandler: @escaping @Sendable (URLSession.ResponseDisposition) -> Void) {
        do {
            guard let response = response as? HTTPURLResponse else { throw VelocityError.invalidResponse }
            try entry(dataTask)?.receiver.begin(response)
            completionHandler(.allow)
        } catch {
            fail(dataTask, error)
            completionHandler(.cancel)
        }
    }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
        do { try entry(dataTask)?.receiver.receive(data) } catch { fail(dataTask, error) }
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didSendBodyData bytesSent: Int64,
                    totalBytesSent: Int64, totalBytesExpectedToSend: Int64) {
        entry(task)?.onSent?(totalBytesSent)
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        guard let entry = lock.withLock({ entries.removeValue(forKey: task.taskIdentifier) }) else { return }
        if let failure = entry.failure ?? error {
            entry.continuation.resume(throwing: failure)
        } else if let response = task.response as? HTTPURLResponse {
            entry.continuation.resume(returning: response)
        } else {
            entry.continuation.resume(throwing: VelocityError.invalidResponse)
        }
    }
}
