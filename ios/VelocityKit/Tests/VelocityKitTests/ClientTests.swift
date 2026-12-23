import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif
import Testing
@testable import VelocityKit

private let account = #"{"id":"u1","username":"mira","role":"owner","status":"active","externalDrives":"rw","createdAt":"2026-01-02T03:04:05.678Z","lastLoginAt":null,"avatarAt":null}"#

@Suite struct AuthenticationTests {
    @Test func signsInAndKeepsOnlyTheSessionCookie() async throws {
        let transport = MockTransport(.json(#"{"success":true,"user":\#(account)}"#, headers: [
            "Set-Cookie": "proxy=1; Path=/, velocity.sid=s%3Anew.sig; Path=/; HttpOnly; SameSite=Lax",
        ]))
        let (session, user) = try await client(transport, cookie: nil).signIn(username: "mi ra", password: "p&ss=1+2")
        #expect(session.cookie == "s%3Anew.sig")
        #expect(user.isOwner)
        #expect(String(decoding: transport.sent[0].body!, as: UTF8.self) == "username=mi%20ra&password=p%26ss%3D1%2B2")
        #expect(transport.sent[0].header("Cookie") == nil)
        #expect(!"\(session)".contains("new.sig"))
        #expect(!String(reflecting: session).contains("new.sig"))
    }

    @Test func explainsFailures() async throws {
        await #expect(throws: VelocityError.invalidCredentials) {
            try await client(MockTransport(.json(#"{"error":"Login failed with provided credentials."}"#, status: 401))).signIn(username: "a", password: "b")
        }
        await #expect(throws: VelocityError.tooManyAttempts) {
            try await client(MockTransport(.json(#"{"error":"too_many_attempts"}"#, status: 429))).signIn(username: "a", password: "b")
        }
        await #expect(throws: VelocityError.noSessionCookie) {
            try await client(MockTransport(.json(#"{"success":true,"user":\#(account)}"#))).signIn(username: "a", password: "b")
        }
    }

    @Test func tellsAnEndedSessionFromARefusedAction() async {
        await #expect(throws: VelocityError.sessionExpired) { try await client(MockTransport(.text("Forbidden", status: 403))).drives() }
        await #expect(throws: VelocityError.refused(code: "read_only_drive", message: "Read-only.")) {
            try await client(MockTransport(.json(#"{"error":"read_only_drive","message":"Read-only."}"#, status: 403))).drives()
        }
        await #expect(throws: VelocityError.refused(code: "forbidden", message: "Drive not available for this account.")) {
            try await client(MockTransport(.text("Drive not available for this account.", status: 403))).list(FolderRef(drive: "e"))
        }
        await #expect(throws: VelocityError.server(status: 403, message: "Something in front of the server blocked the request.")) {
            try await client(MockTransport(.text("<html>blocked</html>", status: 403))).drives()
        }
    }

    @Test func treatsTheContentRedirectAsAnEndedSession() async {
        let item = RemoteItem(name: "a.txt", type: .file, folder: FolderRef())
        await #expect(throws: VelocityError.sessionExpired) {
            try await client(MockTransport(Reply(status: 302, headers: ["Location": "/"]))).bytes(item, range: 0...9)
        }
        await #expect(throws: VelocityError.redirected(to: "https://sso.example.com/login")) {
            try await client(MockTransport(Reply(status: 302, headers: ["Location": "https://sso.example.com/login"]))).bytes(item, range: 0...9)
        }
    }

    @Test func recognisesOtherServers() async {
        for reply in [Reply.text("<!doctype html>", status: 200), .text("nope", status: 404), .json("[]")] {
            await #expect(throws: VelocityError.notVelocity) { try await client(MockTransport(reply)).serverStatus() }
        }
    }

    @Test func signOutAcceptsTheRedirectHome() async throws {
        try await client(MockTransport(Reply(status: 302, headers: ["Location": "/"]))).signOut()
    }

    @Test func reportsWhetherTheSessionStillExists() async throws {
        #expect(try await client(MockTransport(.json(#"{"loggedIn":false}"#))).currentAccount() == nil)
        #expect(try await client(MockTransport(.json(#"{"loggedIn":true,"user":\#(account)}"#))).currentAccount()?.username == "mira")
    }
}

@Suite struct RequestTests {
    @Test func encodesNamesTheServerCanReadBack() {
        let item = RemoteItem(name: "50% off + más & #1?.jpg", type: .file, folder: FolderRef(path: "/My Photos"))
        let api = client(MockTransport(Reply()))
        #expect(api.contentURL(item).absoluteString
            == "https://velocity.example.com/content/My%20Photos/50%25%20off%20%2B%20m%C3%A1s%20%26%20%231%3F.jpg")
        #expect(api.request("GET", "/api/x", query: ["name": "a+b c"]).url?.query == "name=a%2Bb%20c")
        let external = RemoteItem(name: "a", type: .file, folder: FolderRef(drive: "media-usb-1f", path: "/"))
        #expect(api.contentPath(external) == "/drive/media-usb-1f/a")
    }

    @Test func attachesTheSessionToEveryRequest() async throws {
        let transport = MockTransport(.json("[]"))
        _ = try await client(transport).drives()
        #expect(transport.sent[0].header("Cookie") == "velocity.sid=s%3Aabc")
        #expect(transport.sent[0].request.httpShouldHandleCookies == false)
    }

    @Test func sendsOnlyChangedShareSettings() async throws {
        let share = #"{"share":{"token":"t","name":"n","type":"file","access":"public","url":"/share/t"}}"#
        let transport = MockTransport(.json(share))
        let api = client(transport)
        let current = try #require(try await api.existingShare(for: RemoteItem(name: "n", type: .file, folder: FolderRef())))
        _ = try await api.update(current, ShareChanges(access: .public, expiresAt: .remove))
        _ = try await api.update(current, ShareChanges(password: .set("secret1")))
        #expect(Set(transport.sent[1].json.keys) == ["access", "expiresAt"])
        #expect(transport.sent[1].json["expiresAt"] is NSNull)
        #expect(Set(transport.sent[2].json.keys) == ["password"])
        #expect(current.link(on: testServer).absoluteString == "https://velocity.example.com/share/t")
    }

    @Test func waitsForAnOperationAndReportsItsFailure() async throws {
        @Sendable func operation(_ status: String, error: String = "null") -> Reply {
            .json(#"{"id":"o1","type":"rename","status":"\#(status)","itemCount":1,"completedCount":0,"progress":0,"error":\#(error),"createdAt":"2026-01-01T00:00:00.000Z","items":[]}"#)
        }
        let item = RemoteItem(name: "a", type: .file, folder: FolderRef())
        let transport = MockTransport { _, n in n < 2 ? operation("running") : operation("completed") }
        let done = try await client(transport).run(.rename(item, to: "b"))
        #expect(done.status == .completed)
        #expect(transport.sent[0].json["wait"] as? Int == 1000)
        #expect(transport.sent.map(\.path) == ["/api/operations", "/api/operations/o1", "/api/operations/o1"])

        await #expect(throws: VelocityError.operationFailed(message: "Taken.")) {
            try await client(MockTransport(operation("failed", error: #""Taken.""#))).run(.rename(item, to: "b"))
        }
    }

    @Test func readsTheDiskUsageStreamLineByLine() async throws {
        let lines = """
        {"type":"entries","entries":[{"name":"Photos","type":"folder","size":null},{"name":"a.txt","type":"file","size":5}],"hiddenCount":0}
        {"type":"size","name":"Photos","size":1234}
        {"type":"done","hiddenSize":0,"trashSize":9,"disk":{"used":1,"total":2}}

        """
        let events = Recorder<DiskUsageEvent>()
        try await client(MockTransport(.text(lines, status: 200))).diskUsage(FolderRef()) { events.add($0) }
        #expect(events.values.count == 3)
        #expect(events.values[1] == .size(name: "Photos", bytes: 1234))

        await #expect(throws: VelocityError.self) {
            try await client(MockTransport(.text(#"{"type":"entries","entries":[]}"# + "\n", status: 200))).diskUsage(FolderRef()) { _ in }
        }
    }
}

@Suite struct DecodingTests {
    private func decode<T: Decodable>(_ type: T.Type, _ text: String) throws -> T {
        try ServerJSON.decoder().decode(type, from: Data(text.utf8))
    }

    @Test func unknownValuesFallBackSafely() throws {
        let user = try decode(Account.self, #"{"id":"1","username":"x","role":"superuser","status":"frozen","externalDrives":"rwx"}"#)
        #expect(user.role == .user)
        #expect(user.status == .suspended)
        #expect(!user.canRead(drive: "e"))
    }

    @Test func readsDatesWithAndWithoutFractions() {
        #expect(ServerJSON.parseDate("2026-01-02T03:04:05.250Z")?.timeIntervalSince1970 == 1767323045.25)
        #expect(ServerJSON.parseDate("2026-01-02T03:04:05Z")?.timeIntervalSince1970 == 1767323045)
        #expect(ServerJSON.parseDate("yesterday") == nil)
    }

    @Test func permissionsFollowTheServersRules() {
        func user(_ access: Account.DriveAccess) -> Account { Account(id: "1", username: "x", role: .user, externalDrives: access) }
        for access in Account.DriveAccess.allCases {
            #expect(user(access).canWrite(drive: "internal"))
            #expect(user(access).canRead(drive: "e") == (access != .none))
            #expect(user(access).canWrite(drive: "e") == (access == .rw))
        }
    }

    @Test func searchMessages() throws {
        func event(_ text: String) throws -> SearchEvent? { try SearchProtocol.event(from: Data(text.utf8), id: 2, drive: "internal") }
        let results = #"{"type":"search_results","id":2,"data":[{"name":"a.pdf","path":"/Docs","type":"file","mtime":"2026-01-01T00:00:00.000Z","drive":"e","snippet":"x","page":3}]}"#
        guard case .results(let hits)? = try event(results) else { Issue.record("no results"); return }
        #expect(hits[0].item.path == "/Docs/a.pdf")
        #expect(hits[0].item.drive == "e")
        #expect(hits[0].page == 3)
        #expect(try event(#"{"type":"search_results","id":1,"data":[]}"#) == nil)
        #expect(try event(#"{"type":"search_complete","id":2,"truncated":true,"failed":["e"]}"#) == .finished(truncated: true, failedDrives: ["e"]))
        #expect(throws: VelocityError.operationFailed(message: "Bad")) { try event(#"{"type":"search_error","id":2,"message":"Bad"}"#) }
    }
}
