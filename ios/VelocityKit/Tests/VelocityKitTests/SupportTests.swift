import Foundation
import Testing
@testable import VelocityKit

@Suite struct PathTests {
    @Test func joinsAndSplits() {
        #expect(RemotePath.join("/", "a") == "/a")
        #expect(RemotePath.join("/a/", "b") == "/a/b")
        #expect(RemotePath.parent("/a/b") == "/a")
        #expect(RemotePath.parent("/a") == "/")
        #expect(RemotePath.name("/") == "")
        #expect(FolderRef(path: "/a/b").trail.map(\.path) == ["/", "/a", "/a/b"])
        #expect(RemotePath.isInside("/a/b", folder: "/a"))
        #expect(!RemotePath.isInside("/ab", folder: "/a"))
    }

    @Test func checksNewNames() {
        #expect(RemotePath.problem(withNewName: "Summer 2026") == nil)
        for bad in ["", "  ", ".", "..", "a/b", "a\\b", "a:b", ".hidden", String(repeating: "x", count: 256)] {
            #expect(RemotePath.problem(withNewName: bad) != nil)
        }
    }

    @Test func recognisesKinds() {
        #expect(FileKind.of("a.JPG") == .image)
        #expect(FileKind.of("x.tar.gz") == .archive)
        #expect(FileKind.of("README") == .other)
        #expect(FileKind.of(".env") == .other)
        #expect(FileKind.canExtract("x.tar.gz") && !FileKind.canExtract("x.rar"))
    }

    @Test func formatsSizesLikeTheWebClient() {
        #expect(ByteFormat.string(0) == "0 Bytes")
        #expect(ByteFormat.string(512) == "512 Bytes")
        #expect(ByteFormat.string(1536) == "1.5 KB")
        #expect(ByteFormat.string(2 * 1024 * 1024 * 1024) == "2 GB")
    }
}

@Suite struct SortTests {
    private func item(_ name: String, _ type: ItemType = .file, size: Int64? = nil, day: Double = 0) -> RemoteItem {
        RemoteItem(name: name, type: type, folder: FolderRef(), size: size, modified: Date(timeIntervalSince1970: day * 86400))
    }

    @Test func foldersFirstThenKey() {
        let items = [item("b10.txt", size: 1, day: 3), item("b2.txt", size: 9, day: 1), item("Z", .folder), item("a", .folder)]
        #expect(ItemSort().sorted(items).map(\.name) == ["a", "Z", "b2.txt", "b10.txt"])
        #expect(ItemSort(key: .size, ascending: false).sorted(items).map(\.name) == ["a", "Z", "b2.txt", "b10.txt"])
        #expect(ItemSort(key: .modified, ascending: false).sorted(items).map(\.name) == ["a", "Z", "b10.txt", "b2.txt"])
    }
}

@Suite struct OfflineLibraryTests {
    private func setUp() throws -> (URL, OfflineLibrary, RemoteItem) {
        let root = try temporaryFolder()
        let item = RemoteItem(name: "a.pdf", type: .file, folder: FolderRef(path: "/Docs"), size: 5, modified: Date(timeIntervalSince1970: 1000))
        return (root, try OfflineLibrary(root: root.appendingPathComponent("offline")), item)
    }

    private func download(_ text: String, in root: URL) throws -> URL {
        let url = root.appendingPathComponent(UUID().uuidString)
        try Data(text.utf8).write(to: url)
        return url
    }

    @Test func tracksCopiesAcrossLaunches() throws {
        let (root, library, item) = try setUp()
        defer { try? FileManager.default.removeItem(at: root) }
        try library.add(item, from: download("hello", in: root))
        let reopened = try OfflineLibrary(root: root.appendingPathComponent("offline"))
        let entry = try #require(reopened.entry(for: item))
        #expect(reopened.totalSize == 5)
        #expect(reopened.url(for: entry).pathExtension == "pdf")
        #expect(try String(contentsOf: reopened.url(for: entry), encoding: .utf8) == "hello")
    }

    @Test func noticesWhenTheServersFileChanged() throws {
        let (root, library, item) = try setUp()
        defer { try? FileManager.default.removeItem(at: root) }
        #expect(library.state(of: item) == .notSaved)
        try library.add(item, from: download("hello", in: root))
        #expect(library.state(of: item) == .saved)
        #expect(library.state(of: RemoteItem(name: item.name, type: .file, folder: item.folder, size: 5, modified: Date())) == .outdated)
        #expect(library.state(of: RemoteItem(name: item.name, type: .file, folder: item.folder, size: 6, modified: item.modified)) == .outdated)
        #expect(library.state(of: RemoteItem(name: item.name, type: .file, folder: item.folder, modified: item.modified)) == .saved)
    }

    @Test func replacingAndRemovingLeavesNothingBehind() throws {
        let (root, library, item) = try setUp()
        defer { try? FileManager.default.removeItem(at: root) }
        let folder = root.appendingPathComponent("offline").path
        try library.add(item, from: download("hello", in: root))
        try library.add(item, from: download("newer", in: root))
        #expect(try FileManager.default.contentsOfDirectory(atPath: folder).count == 2)
        try library.remove(item)
        #expect(try FileManager.default.contentsOfDirectory(atPath: folder) == ["index.json"])
        try Data("stray".utf8).write(to: URL(fileURLWithPath: folder + "/stray.bin"))
        _ = try OfflineLibrary(root: URL(fileURLWithPath: folder))
        #expect(try FileManager.default.contentsOfDirectory(atPath: folder) == ["index.json"])
    }
}

@Suite struct TreemapTests {
    @Test func fillsTheSpaceInProportion() {
        let tiles = Treemap.tiles([6, 6, 4, 3, 2, 2, 1, 0], size: { Int64($0) }, width: 600, height: 400)
        #expect(tiles.count == 7)
        #expect(abs(tiles.reduce(0) { $0 + $1.width * $1.height } - 240_000) < 1)
        #expect(abs(tiles[0].width * tiles[0].height - 60_000) < 1)
        for tile in tiles { #expect(tile.x >= -0.01 && tile.y >= -0.01 && tile.x + tile.width <= 600.01 && tile.y + tile.height <= 400.01) }
        #expect(Treemap.tiles([Int](), size: { Int64($0) }, width: 10, height: 10).isEmpty)
    }
}

@Suite struct ZipReaderTests {
    /// Two entries, `a.txt` (5 bytes) and `dir/`, as written by a plain zip tool.
    private func archive() -> Data {
        func le(_ value: Int, _ length: Int) -> [UInt8] { (0..<length).map { UInt8(value >> (8 * $0) & 0xFF) } }
        var directory: [UInt8] = []
        for (name, size) in [("a.txt", 5), ("dir/", 0)] {
            directory += le(0x02014b50, 4) + le(0, 4) + le(0x800, 2) + le(0, 10) + le(size, 4) + le(size, 4)
            directory += le(name.utf8.count, 2) + le(0, 16) + Array(name.utf8)
        }
        let body = [UInt8](repeating: 7, count: 100)
        return Data(body + directory + le(0x06054b50, 4) + le(0, 4) + le(2, 2) + le(2, 2) + le(directory.count, 4) + le(100, 4) + le(0, 2))
    }

    @Test func listsWithoutReadingTheWholeFile() async throws {
        let data = archive()
        let listing = try await ZipReader.list(size: Int64(data.count)) { data.subdata(in: Int($0.lowerBound)..<Int($0.upperBound) + 1) }
        #expect(listing.entries.map(\.path) == ["a.txt", "dir/"])
        #expect(listing.entries[0].size == 5)
        #expect(listing.entries[1].isFolder)
    }

    @Test func refusesDamagedArchives() async {
        let whole = archive()
        for data in [Data(repeating: 0, count: 500), whole.prefix(60), whole.dropLast(3)] {
            let bytes = Data(data)
            await #expect(throws: VelocityError.self) {
                try await ZipReader.list(size: Int64(bytes.count)) { bytes.subdata(in: Int($0.lowerBound)..<Int($0.upperBound) + 1) }
            }
        }
    }
}
