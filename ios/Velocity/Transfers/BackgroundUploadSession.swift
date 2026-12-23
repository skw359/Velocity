import Foundation
import VelocityKit

/// The iOS session that sends chunks while the app isn't running. It only uploads whole files, so
/// each chunk is written out as one first; one connection keeps them in the order the server needs.
final class BackgroundUploadSession: NSObject, URLSessionDataDelegate, @unchecked Sendable {
    struct Finished: Sendable {
        let step: BackgroundPlan.Step
        let status: Int?
        let location: String
        let body: Data
        let wasCancelled: Bool
    }

    private let lock = NSLock()
    private var bodies: [Int: Data] = [:]
    private let onFinish: @Sendable (Finished) -> Void
    private let onEventsDelivered: @Sendable () -> Void
    private var session: URLSession!

    init(identifier: String, onFinish: @escaping @Sendable (Finished) -> Void,
         onEventsDelivered: @escaping @Sendable () -> Void) {
        self.onFinish = onFinish
        self.onEventsDelivered = onEventsDelivered
        super.init()
        let configuration = URLSessionConfiguration.background(withIdentifier: identifier)
        configuration.httpMaximumConnectionsPerHost = 1
        configuration.httpCookieStorage = nil
        configuration.httpShouldSetCookies = false
        configuration.urlCache = nil
        configuration.isDiscretionary = false
        configuration.sessionSendsLaunchEvents = true
        session = URLSession(configuration: configuration, delegate: self, delegateQueue: nil)
    }

    func enqueue(_ step: BackgroundPlan.Step, _ request: URLRequest, file: URL) {
        let task = session.uploadTask(with: request, fromFile: file)
        task.taskDescription = (try? JSONEncoder().encode(step)).map { String(decoding: $0, as: UTF8.self) }
        task.resume()
    }

    func hasTasks() async -> Bool { await !session.allTasks.isEmpty }

    /// Returns once nothing is in flight any more, so a chunk can't arrive behind the foreground's back.
    func cancelAll() async {
        for task in await session.allTasks { task.cancel() }
        for _ in 0..<50 {
            if await session.allTasks.isEmpty { return }
            try? await Task.sleep(for: .milliseconds(40))
        }
    }

    func invalidate() { session.invalidateAndCancel() }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
        lock.withLock {
            // Only ever a short message; anything longer isn't from Velocity.
            if bodies[dataTask.taskIdentifier, default: Data()].count < 64 * 1024 { bodies[dataTask.taskIdentifier, default: Data()].append(data) }
        }
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        let body = lock.withLock { bodies.removeValue(forKey: task.taskIdentifier) } ?? Data()
        guard let text = task.taskDescription, let step = try? JSONDecoder().decode(BackgroundPlan.Step.self, from: Data(text.utf8)) else { return }
        let response = error == nil ? task.response as? HTTPURLResponse : nil
        // A redirect was followed: whatever answered, it wasn't the upload route.
        let strayed = response != nil && response?.url?.path != task.originalRequest?.url?.path
        onFinish(Finished(step: step, status: strayed ? 302 : response?.statusCode, location: strayed ? "/" : "", body: strayed ? Data() : body,
                          wasCancelled: (error as? URLError)?.code == .cancelled))
    }

    func urlSessionDidFinishEvents(forBackgroundURLSession session: URLSession) { onEventsDelivered() }
}
