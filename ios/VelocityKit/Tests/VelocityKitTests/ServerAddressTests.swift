import Foundation
import Testing
@testable import VelocityKit

@Suite struct ServerAddressTests {
    private func origins(_ input: String, insecure: Bool = false) throws -> [String] {
        try ServerAddress.candidates(for: input, allowInsecureLocal: insecure).map(\.origin)
    }

    @Test(arguments: [
        ("https://velocity.example.com", "https://velocity.example.com"),
        ("  velocity.example.com/ ", "https://velocity.example.com"),
        ("HTTPS://Velocity.Example.com:443/app", "https://velocity.example.com"),
        ("velocity.example.com:8443", "https://velocity.example.com:8443"),
        ("https://velocity.example.com/share/abc?x=1#y", "https://velocity.example.com"),
        ("https://[fd00::1]:3000", "https://[fd00::1]:3000"),
        ("fd00::1", "https://[fd00::1]"),
    ])
    func normalizes(input: String, expected: String) throws {
        #expect(try origins(input) == [expected])
    }

    @Test func triesPlainHTTPLastAndOnlyWhenAllowed() throws {
        #expect(try origins("192.168.1.5") == ["https://192.168.1.5"])
        #expect(try origins("192.168.1.5", insecure: true) == ["https://192.168.1.5", "http://192.168.1.5:3000"])
        #expect(try origins("nas.local:8080", insecure: true) == ["https://nas.local:8080", "http://nas.local:8080"])
        #expect(try origins("http://nas:3000", insecure: true) == ["http://nas:3000"])
        #expect(try origins("velocity.example.com", insecure: true) == ["https://velocity.example.com"])
    }

    @Test func refusesUnencryptedConnections() {
        #expect(throws: ServerAddressError.insecurePublicHost("velocity.example.com")) {
            try origins("http://velocity.example.com", insecure: true)
        }
        #expect(throws: ServerAddressError.insecurePublicHost("8.8.8.8")) { try origins("http://8.8.8.8", insecure: true) }
        #expect(throws: ServerAddressError.insecureNotAllowed("192.168.1.5")) { try origins("http://192.168.1.5:3000") }
    }

    @Test(arguments: ["https://", "http//x", "https://user:secret@velocity.example.com", "velocity example", "-x.com", "a..b", "host:99999"])
    func refusesMalformed(input: String) {
        #expect(throws: ServerAddressError.malformed) { try origins(input) }
    }

    @Test func refusesOtherSchemesAndEmptyInput() {
        #expect(throws: ServerAddressError.unsupportedScheme("ftp")) { try origins("ftp://nas.local") }
        #expect(throws: ServerAddressError.empty) { try origins("   ") }
    }

    @Test(arguments: ["10.1.2.3", "172.31.0.1", "192.168.0.1", "100.100.1.1", "127.0.0.1", "169.254.1.1", "::1", "fd12::1", "fe80::1", "nas", "nas.local"])
    func recognisesLocalHosts(host: String) { #expect(LocalNetwork.contains(host: host)) }

    @Test(arguments: ["11.1.2.3", "172.32.0.1", "192.169.0.1", "100.128.0.1", "2001:db8::1", "example.com", "local.example.com", "10.example.com"])
    func recognisesPublicHosts(host: String) { #expect(!LocalNetwork.contains(host: host)) }

    @Test func ownsOnlyItsOwnOrigin() {
        #expect(testServer.owns(URL(string: "https://velocity.example.com:443/content/a")))
        #expect(!testServer.owns(URL(string: "http://velocity.example.com/content/a")))
        #expect(!testServer.owns(URL(string: "https://velocity.example.com.evil.net/")))
        #expect(!testServer.owns(URL(string: "https://velocity.example.com:8443/")))
        #expect(!testServer.owns(nil))
    }

    @Test func buildsSocketAddress() {
        #expect(testServer.webSocketURL("/?ticket=a").absoluteString == "wss://velocity.example.com/?ticket=a")
        #expect(ServerAddress(scheme: "http", host: "nas", port: 3000).webSocketURL("/").absoluteString == "ws://nas:3000/")
    }
}
