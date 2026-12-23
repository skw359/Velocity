import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif

/// One account's connection to one server. Every request is built here from the server's own
/// address, so the session cookie can't be sent anywhere else.
public final class VelocityClient: Sendable {
    public let server: ServerAddress
    let transport: HTTPTransport
    private let cookie: String?

    public init(server: ServerAddress, cookie: String? = nil, transport: HTTPTransport) {
        self.server = server
        self.cookie = cookie
        self.transport = transport
    }

    public convenience init(session: Session, transport: HTTPTransport) {
        self.init(server: session.server, cookie: session.cookie, transport: transport)
    }

    // MARK: Requests

    enum Payload {
        case none
        case json(any Encodable)
        case form(KeyValuePairs<String, String>)
        case raw(Data, contentType: String)
    }

    /// For work that measures or packs whole folders before its first byte.
    static let patient: TimeInterval = 15 * 60

    public func request(_ method: String = "GET", _ path: String, query: KeyValuePairs<String, String> = [:],
                        timeout: TimeInterval? = nil) -> URLRequest {
        let suffix = query.map { "\($0.key)=\(RemotePath.percentEncode($0.value))" }.joined(separator: "&")
        var request = URLRequest(url: server.url(suffix.isEmpty ? path : "\(path)?\(suffix)"))
        request.httpMethod = method
        request.httpShouldHandleCookies = false
        if let timeout { request.timeoutInterval = timeout }
        if let cookie { request.setValue("\(Session.cookieName)=\(cookie)", forHTTPHeaderField: "Cookie") }
        return request
    }

    @discardableResult
    func perform(_ method: String = "GET", _ path: String, query: KeyValuePairs<String, String> = [:],
                 payload: Payload = .none, timeout: TimeInterval? = nil) async throws -> (Data, HTTPURLResponse) {
        var request = request(method, path, query: query, timeout: timeout)
        var body: Data?
        switch payload {
        case .none: break
        case .json(let value):
            body = try ServerJSON.encoder().encode(value)
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        case .form(let fields):
            let form = MultipartForm(fields)
            body = form.data
            request.setValue(form.contentType, forHTTPHeaderField: "Content-Type")
        case .raw(let data, let contentType):
            body = data
            request.setValue(contentType, forHTTPHeaderField: "Content-Type")
        }
        let receiver = DataReceiver()
        let response = try await transport.send(request, body: body, onSent: nil, receiver: receiver)
        try Self.check(response, receiver.data)
        return (receiver.data, response)
    }

    static func check(_ response: HTTPURLResponse, _ body: @autoclosure () -> Data) throws {
        guard !(200..<300).contains(response.statusCode) else { return }
        let headers = ["location": response.value(forHTTPHeaderField: "Location") ?? ""]
        throw VelocityError.from(status: response.statusCode, headers: headers, body: body())
    }

    func fetch<T: Decodable>(as type: T.Type = T.self, _ method: String = "GET", _ path: String,
                             query: KeyValuePairs<String, String> = [:], payload: Payload = .none,
                             timeout: TimeInterval? = nil) async throws -> T {
        let (data, _) = try await perform(method, path, query: query, payload: payload, timeout: timeout)
        do {
            return try ServerJSON.decoder().decode(T.self, from: data)
        } catch {
            throw VelocityError.invalidResponse
        }
    }

    // MARK: Signing in

    /// Also how an address is recognised as Velocity: nothing else answers this way.
    public func serverStatus() async throws -> ServerStatus {
        do {
            return try await fetch("GET", "/api/auth/bootstrap", timeout: 15)
        } catch VelocityError.invalidResponse, VelocityError.notFound, VelocityError.unsupported, VelocityError.refused,
                VelocityError.sessionExpired {
            throw VelocityError.notVelocity
        }
    }

    public func signIn(username: String, password: String) async throws -> (Session, Account) {
        struct Reply: Decodable { let user: Account }
        let form = "username=\(RemotePath.percentEncode(username))&password=\(RemotePath.percentEncode(password))"
        do {
            let (data, response) = try await perform("POST", "/login",
                payload: .raw(Data(form.utf8), contentType: "application/x-www-form-urlencoded"))
            let account = try ServerJSON.decoder().decode(Reply.self, from: data).user
            return (try session(from: response, account: account), account)
        } catch VelocityError.refused(let code, _) where code.hasPrefix("Login failed") {
            throw VelocityError.invalidCredentials
        } catch is DecodingError {
            throw VelocityError.invalidResponse
        }
    }

    public func signUp(username: String, password: String) async throws -> (Session, Account) {
        struct Reply: Decodable { let user: Account }
        struct Credentials: Encodable { let username: String, password: String }
        do {
            let (data, response) = try await perform("POST", "/api/signup",
                payload: .json(Credentials(username: username, password: password)))
            let account = try ServerJSON.decoder().decode(Reply.self, from: data).user
            return (try session(from: response, account: account), account)
        } catch is DecodingError {
            throw VelocityError.invalidResponse
        } catch VelocityError.conflict {
            throw VelocityError.conflict(message: "That username is already taken.")
        }
    }

    private func session(from response: HTTPURLResponse, account: Account) throws -> Session {
        guard let cookie = SessionCookie.value(in: response) else { throw VelocityError.noSessionCookie }
        return Session(server: server, username: account.username, accountID: account.id, cookie: cookie)
    }

    /// The account as it is now, or nil when the session has ended.
    public func currentAccount() async throws -> Account? {
        struct Reply: Decodable { let loggedIn: Bool; let user: Account? }
        let reply: Reply = try await fetch("GET", "/api/auth-status")
        return reply.loggedIn ? reply.user : nil
    }

    /// Ends the session on the server. Its answer is a redirect to the sign-in page.
    public func signOut() async throws {
        do {
            try await perform("GET", "/logout", timeout: 10)
        } catch VelocityError.sessionExpired {}
    }

    // MARK: Browsing

    public func drives() async throws -> [Drive] {
        try await fetch("GET", "/api/drives")
    }

    public func storage(drive: String) async throws -> StorageUsage {
        try await fetch("GET", "/api/storage", query: ["drive": drive])
    }

    public func list(_ folder: FolderRef) async throws -> [RemoteItem] {
        let entries: [ListedEntry] = try await fetch("GET", "/api/list", query: ["path": folder.path, "drive": folder.drive])
        return entries.map { RemoteItem(name: $0.name, type: $0.type, folder: folder, size: $0.size, modified: $0.mtime) }
    }

    public func info(_ item: RemoteItem) async throws -> ItemInfo {
        try await fetch("GET", "/api/info", query: ["name": item.name, "path": item.folder.path, "drive": item.drive],
                        timeout: Self.patient)
    }

    struct Selection: Encodable {
        struct Item: Encodable { let name: String, path: String, drive: String }
        let items: [Item]

        init(_ items: [RemoteItem]) {
            self.items = items.map { Item(name: $0.name, path: $0.folder.path, drive: $0.drive) }
        }
    }

    public func info(_ items: [RemoteItem]) async throws -> SelectionInfo {
        try await fetch("POST", "/api/info-multiple", payload: .json(Selection(items)), timeout: Self.patient)
    }

    public func conflicts(in folder: FolderRef, names: [String]) async throws -> NameConflicts {
        let list = String(decoding: try JSONEncoder().encode(names), as: UTF8.self)
        return try await fetch("POST", "/api/check-conflicts",
                               payload: .form(["path": folder.path, "drive": folder.drive, "names": list]))
    }

    public func saveText(_ text: String, to item: RemoteItem) async throws {
        struct Body: Encodable { let name: String, path: String, drive: String, content: String }
        try await perform("POST", "/api/save-file",
                          payload: .json(Body(name: item.name, path: item.folder.path, drive: item.drive, content: text)))
    }

    // MARK: File contents

    /// `/content` and `/drive/<id>` rather than `/api/download`: only these send a length and
    /// accept ranges, which progress, seeking and resuming need.
    public func contentPath(_ item: RemoteItem) -> String {
        let base = item.drive == FolderRef.internalDrive ? "/content" : "/drive/\(RemotePath.percentEncode(item.drive))"
        return "\(base)/\(RemotePath.percentEncodePath(item.path))"
    }

    public func contentRequest(_ item: RemoteItem) -> URLRequest {
        request("GET", contentPath(item))
    }

    public func contentURL(_ item: RemoteItem) -> URL { server.url(contentPath(item)) }

    /// For AVFoundation, which makes its own requests. Scoped to this host, and to HTTPS where the
    /// server uses it.
    public func mediaCookie() -> HTTPCookie? {
        guard let cookie else { return nil }
        var properties: [HTTPCookiePropertyKey: Any] = [
            .name: Session.cookieName, .value: cookie, .domain: server.host, .path: "/",
        ]
        if server.isSecure { properties[.secure] = "TRUE" }
        return HTTPCookie(properties: properties)
    }

    /// A folder as a zip the server builds as it sends it: no known size, and it can't be resumed.
    public func folderZipRequest(_ folder: RemoteItem) -> URLRequest {
        request("GET", "/api/download", query: ["name": folder.name, "path": folder.folder.path, "drive": folder.drive],
                timeout: Self.patient)
    }

    public func zipRequest(_ items: [RemoteItem]) throws -> URLRequest {
        var request = request("POST", "/api/download-multiple", timeout: Self.patient)
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try JSONEncoder().encode(Selection(items))
        return request
    }

    public func thumbnail(_ item: RemoteItem) async throws -> Data {
        try await perform("GET", "/api/thumbnail", query: ["path": item.path, "drive": item.drive]).0
    }

    /// The JPEG the server made of a CR3 photo, if it has the tools for it.
    public func rawPreviewPath(_ item: RemoteItem) async throws -> String {
        struct Reply: Decodable { let previewUrl: String }
        let reply: Reply = try await fetch("GET", "/api/preview/raw", query: ["path": item.path, "drive": item.drive])
        guard reply.previewUrl.hasPrefix("/"), !reply.previewUrl.hasPrefix("//") else { throw VelocityError.invalidResponse }
        return reply.previewUrl
    }

    public func bytes(_ item: RemoteItem, range: ClosedRange<Int64>) async throws -> Data {
        var request = contentRequest(item)
        request.setValue("bytes=\(range.lowerBound)-\(range.upperBound)", forHTTPHeaderField: "Range")
        let receiver = DataReceiver()
        let response = try await transport.send(request, body: nil, onSent: nil, receiver: receiver)
        try Self.check(response, receiver.data)
        // A proxy that ignores Range would otherwise pass the start of the file off as the part asked for.
        guard response.statusCode == 206 || range.lowerBound == 0 else { throw VelocityError.invalidResponse }
        return receiver.data
    }

    public func downloadPreview(at path: String, to destination: URL) async throws {
        try await download(request("GET", path), to: destination)
    }

    /// Streams a file to `destination`, which only appears once complete.
    public func download(_ request: URLRequest, to destination: URL, expectedSize: Int64? = nil,
                         progress: ProgressHandler? = nil) async throws {
        let manager = FileManager.default
        try manager.createDirectory(at: destination.deletingLastPathComponent(), withIntermediateDirectories: true)
        let partial = destination.appendingPathExtension("partial-\(UUID().uuidString.prefix(8))")
        defer { try? manager.removeItem(at: partial) }
        let receiver = try FileReceiver(url: partial, onProgress: progress)
        defer { receiver.close() }
        let response = try await transport.send(request, body: nil, onSent: nil, receiver: receiver)
        try Self.check(response, receiver.errorBody)
        receiver.close()
        if let expectedSize, receiver.received != expectedSize { throw VelocityError.incompleteDownload }
        try? manager.removeItem(at: destination)
        try manager.moveItem(at: partial, to: destination)
    }

    // MARK: Operations

    public func start(_ operation: OperationRequest) async throws -> ServerOperation {
        try await fetch("POST", "/api/operations", payload: .json(operation), timeout: Self.patient)
    }

    /// Throws `insufficientStorage` when the whole of it wouldn't fit.
    public func checkSpace(for operation: OperationRequest) async throws {
        try await perform("POST", "/api/check-space", payload: .json(operation), timeout: Self.patient)
    }

    public func activeOperations() async throws -> [ServerOperation] {
        try await fetch("GET", "/api/operations")
    }

    public func recentOperations(limit: Int = 50) async throws -> [ServerOperation] {
        try await fetch("GET", "/api/operations", query: ["all": "1", "limit": String(limit)])
    }

    public func operation(_ id: String) async throws -> ServerOperation {
        try await fetch("GET", "/api/operations/\(RemotePath.percentEncode(id))")
    }

    public func cancelOperation(_ id: String) async throws {
        try await perform("DELETE", "/api/operations/\(RemotePath.percentEncode(id))")
    }

    public func heartbeat(operation id: String) async throws {
        try await perform("POST", "/api/operations/\(RemotePath.percentEncode(id))/heartbeat")
    }

    /// Starts an operation and waits for its end, checking less and less often.
    public func run(_ operation: OperationRequest, onUpdate: (@Sendable (ServerOperation) -> Void)? = nil) async throws -> ServerOperation {
        var request = operation
        request.wait = 1000
        var current = try await start(request)
        var delay = 0.4
        while !current.status.isFinal {
            onUpdate?(current)
            try await Task.sleep(for: .seconds(delay))
            delay = min(delay * 1.5, 3)
            do {
                current = try await self.operation(current.id)
            } catch let error as VelocityError where error.isTransient {
                continue // the server carries on without us
            }
        }
        onUpdate?(current)
        if current.status == .failed { throw VelocityError.operationFailed(message: current.error ?? "That didn’t work.") }
        return current
    }

    // MARK: Trash

    public func trash() async throws -> TrashList { try await fetch("GET", "/api/trash") }

    public func restore(_ item: TrashItem) async throws -> RestoredItem {
        try await fetch("POST", "/api/trash/\(RemotePath.percentEncode(item.id))/restore", timeout: Self.patient)
    }

    public func deleteForever(_ item: TrashItem) async throws {
        try await perform("DELETE", "/api/trash/\(RemotePath.percentEncode(item.id))", timeout: Self.patient)
    }

    public func emptyTrash() async throws {
        try await perform("DELETE", "/api/trash", timeout: Self.patient)
    }

    // MARK: Storage

    /// What fills a folder: its entries at once, then each subfolder's size as it is measured.
    public func diskUsage(_ folder: FolderRef, onEvent: @escaping @Sendable (DiskUsageEvent) -> Void) async throws {
        let request = request("GET", "/api/disk-usage", query: ["path": folder.path, "drive": folder.drive], timeout: Self.patient)
        let finished = Flag()
        let receiver = LineReceiver { line in
            guard let event = try? ServerJSON.decoder().decode(DiskUsageEvent.self, from: line) else { throw VelocityError.invalidResponse }
            if case .done = event { finished.raise() }
            onEvent(event)
        }
        let response = try await transport.send(request, body: nil, onSent: nil, receiver: receiver)
        try Self.check(response, receiver.errorBody)
        guard finished.isRaised else { throw VelocityError.unreachable(message: "Measuring stopped early. Try again.") }
    }

    private struct ScanReply: Decodable { let scan: DuplicateScan? }

    public func duplicateScan() async throws -> DuplicateScan? {
        try await fetch(as: ScanReply.self, "GET", "/api/duplicates").scan
    }

    public func startDuplicateScan(drive: String, minimumSize: Int64) async throws -> DuplicateScan? {
        struct Body: Encodable { let drive: String, minSize: Int64 }
        return try await fetch(as: ScanReply.self, "POST", "/api/duplicates",
                               payload: .json(Body(drive: drive, minSize: minimumSize))).scan
    }

    public func cancelDuplicateScan() async throws { try await perform("DELETE", "/api/duplicates") }

    public func cleanDuplicates(scan: DuplicateScan, files: Set<Int>) async throws -> DuplicateCleanup {
        struct Body: Encodable { let scanId: String, fileIds: [Int] }
        return try await fetch("POST", "/api/duplicates/clean",
                               payload: .json(Body(scanId: scan.id, fileIds: files.sorted())), timeout: Self.patient)
    }

    // MARK: Quick access

    public func quickAccess() async throws -> QuickAccess { try await fetch("GET", "/api/quick-access") }

    private struct Location: Encodable {
        let drive: String, path: String
        var name: String?
    }

    public func pin(_ folder: FolderRef) async throws -> QuickAccess {
        try await fetch("POST", "/api/quick-access/pins", payload: .json(Location(drive: folder.drive, path: folder.path)))
    }

    public func unpin(_ folder: FolderRef) async throws -> QuickAccess {
        try await fetch("DELETE", "/api/quick-access/pins", query: ["drive": folder.drive, "path": folder.path])
    }

    public func noteOpened(_ item: RemoteItem) async throws -> QuickAccess {
        try await fetch("POST", "/api/quick-access/recent",
                        payload: .json(Location(drive: item.drive, path: item.folder.path, name: item.name)))
    }

    public func forgetRecent(_ item: RemoteItem?) async throws -> QuickAccess {
        guard let item else { return try await fetch("DELETE", "/api/quick-access/recent") }
        return try await fetch("DELETE", "/api/quick-access/recent", query: ["drive": item.drive, "path": item.path])
    }

    // MARK: Sharing

    private struct ShareReply: Decodable { let share: Share? }
    private struct ShareList: Decodable { let shares: [Share] }

    private func required(_ reply: ShareReply) throws -> Share {
        guard let share = reply.share else { throw VelocityError.invalidResponse }
        return share
    }

    public func existingShare(for item: RemoteItem, request: Bool = false) async throws -> Share? {
        try await fetch(as: ShareReply.self, "GET", "/api/share",
                        query: ["name": item.name, "path": item.folder.path, "drive": item.drive, "kind": request ? "request" : "view"]).share
    }

    /// Makes the link, or returns the one the item already has. A new link to view opens only for
    /// its owner until its access is changed; a new file request accepts files straight away.
    public func createShare(for item: RemoteItem, request: Bool = false) async throws -> Share {
        try required(await fetch("POST", "/api/share",
                                 payload: .form(["name": item.name, "path": item.folder.path, "drive": item.drive,
                                                 "kind": request ? "request" : "view"])))
    }

    public func createShare(for items: [RemoteItem]) async throws -> Share {
        try required(await fetch("POST", "/api/share-multiple", payload: .json(Selection(items))))
    }

    public func shares() async throws -> [Share] {
        try await fetch(as: ShareList.self, "GET", "/api/shares").shares
    }

    public func update(_ share: Share, _ changes: ShareChanges) async throws -> Share {
        try required(await fetch("PUT", "/api/share/\(RemotePath.percentEncode(share.token))", payload: .json(changes)))
    }

    public func revoke(_ share: Share) async throws {
        try await perform("DELETE", "/api/share/\(RemotePath.percentEncode(share.token))")
    }

    // MARK: Account

    private struct AccountReply: Decodable { let account: Account }

    public func changePassword(current: String, new: String) async throws {
        struct Body: Encodable { let currentPassword: String, newPassword: String }
        try await perform("POST", "/api/account/password", payload: .json(Body(currentPassword: current, newPassword: new)))
    }

    public func avatar(version: String) async throws -> Data {
        try await perform("GET", "/api/account/avatar", query: ["v": version]).0
    }

    public func setAvatar(_ image: Data, contentType: String) async throws -> Account {
        try await fetch(as: AccountReply.self, "PUT", "/api/account/avatar", payload: .raw(image, contentType: contentType)).account
    }

    public func removeAvatar() async throws -> Account {
        try await fetch(as: AccountReply.self, "DELETE", "/api/account/avatar").account
    }

    public func appPasswords() async throws -> [AppPassword] {
        struct Reply: Decodable { let passwords: [AppPassword] }
        return try await fetch(as: Reply.self, "GET", "/api/account/app-passwords").passwords
    }

    public func createAppPassword(name: String, accountPassword: String) async throws -> NewAppPassword {
        struct Body: Encodable { let name: String, currentPassword: String }
        return try await fetch("POST", "/api/account/app-passwords",
                               payload: .json(Body(name: name, currentPassword: accountPassword)))
    }

    public func revokeAppPassword(_ id: String) async throws {
        try await missingAs("That app password was already revoked.") {
            try await self.perform("DELETE", "/api/account/app-passwords/\(RemotePath.percentEncode(id))")
        }
    }

    // MARK: Administration (owner only)

    public func accounts() async throws -> AccountList { try await fetch("GET", "/api/admin/users") }

    public func createAccount(username: String, password: String, access: Account.DriveAccess) async throws -> Account {
        struct Body: Encodable { let username: String, password: String, externalDrives: String }
        return try await fetch(as: AccountReply.self, "POST", "/api/admin/users",
                               payload: .json(Body(username: username, password: password, externalDrives: access.rawValue))).account
    }

    public func resetPassword(of account: Account, to password: String) async throws {
        struct Body: Encodable { let newPassword: String }
        try await missingAs("That account no longer exists.") {
            try await self.perform("POST", self.adminPath(account, "/password"), payload: .json(Body(newPassword: password)))
        }
    }

    public func setStatus(of account: Account, to status: Account.Status) async throws -> Account {
        try await missingAs("That account no longer exists.") {
            try await self.fetch(as: AccountReply.self, "POST", self.adminPath(account, "/status"),
                                 payload: .json(["status": status.rawValue])).account
        }
    }

    public func setDriveAccess(of account: Account, to access: Account.DriveAccess) async throws -> Account {
        try await missingAs("That account no longer exists.") {
            try await self.fetch(as: AccountReply.self, "POST", self.adminPath(account, "/drives"),
                                 payload: .json(["externalDrives": access.rawValue])).account
        }
    }

    public func deleteAccount(_ account: Account, deleteFiles: Bool) async throws {
        try await missingAs("That account no longer exists.") {
            try await self.perform("DELETE", self.adminPath(account, ""), query: deleteFiles ? ["deleteFiles": "1"] : [:],
                                   timeout: Self.patient)
        }
    }

    private func adminPath(_ account: Account, _ suffix: String) -> String {
        "/api/admin/users/\(RemotePath.percentEncode(account.id))\(suffix)"
    }

    /// These routes answer a missing record exactly as the API answers a missing route.
    @discardableResult
    private func missingAs<T>(_ message: String, _ body: () async throws -> T) async throws -> T {
        do { return try await body() } catch VelocityError.unsupported { throw VelocityError.notFound(message: message) }
    }

    // MARK: Server

    public func bandwidth() async throws -> BandwidthTotals { try await fetch("GET", "/api/bandwidth") }
    public func cpu() async throws -> CPUUsage { try await fetch("GET", "/api/cpu-utilization") }

    /// Lets the search WebSocket through where a proxy rewrites Host. Nil on servers without tickets.
    func searchTicket() async throws -> String? {
        struct Reply: Decodable { let ticket: String }
        do {
            return try await fetch(as: Reply.self, "POST", "/api/search-ticket").ticket
        } catch VelocityError.unsupported {
            return nil
        }
    }
}

final class Flag: @unchecked Sendable {
    private let lock = NSLock()
    private var raised = false
    var isRaised: Bool { lock.withLock { raised } }
    func raise() { lock.withLock { raised = true } }
}
