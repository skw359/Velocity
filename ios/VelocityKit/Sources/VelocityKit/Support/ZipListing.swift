import Foundation

public struct ZipEntry: Hashable, Identifiable, Sendable {
    public let path: String
    public let size: Int64
    public let compressedSize: Int64
    public let isFolder: Bool
    public var id: String { path }
}

public struct ZipListing: Sendable {
    public let entries: [ZipEntry]
    /// More entries than were read.
    public let totalEntries: Int
}

/// Reads what is in a zip from its directory at the end of the file, so a large archive on the
/// server can be looked into without downloading it.
public enum ZipReader {
    public typealias RangeReader = @Sendable (ClosedRange<Int64>) async throws -> Data

    static let maxDirectoryBytes: Int64 = 4 * 1024 * 1024

    public static func list(size: Int64, read: RangeReader) async throws -> ZipListing {
        let tailLength = min(size, 65_557) // the end record plus its longest possible comment
        guard tailLength >= 22 else { throw VelocityError.invalidResponse }
        let tailStart = size - tailLength
        let tail = [UInt8](try await read(tailStart...(size - 1)))
        guard let end = (0...max(0, tail.count - 22)).reversed().first(where: { signature(tail, $0) == 0x0605_4b50 }),
              tail.count >= 22 else { throw VelocityError.invalidResponse }

        var count = int(tail, end + 10, 2)
        var directorySize = int(tail, end + 12, 4)
        var directoryStart = int(tail, end + 16, 4)
        if count == 0xFFFF || directorySize == 0xFFFF_FFFF || directoryStart == 0xFFFF_FFFF {
            guard end >= 20, signature(tail, end - 20) == 0x0706_4b50 else { throw VelocityError.invalidResponse }
            let at = int(tail, end - 12, 8)
            guard at >= 0, at <= size - 56 else { throw VelocityError.invalidResponse }
            let record = [UInt8](try await read(at...(at + 55)))
            guard record.count >= 56, signature(record, 0) == 0x0606_4b50 else { throw VelocityError.invalidResponse }
            count = int(record, 32, 8)
            directorySize = int(record, 40, 8)
            directoryStart = int(record, 48, 8)
        }
        guard count >= 0, directorySize >= 0, directoryStart >= 0, directoryStart <= size - directorySize else { throw VelocityError.invalidResponse }
        guard directorySize > 0 else { return ZipListing(entries: [], totalEntries: 0) }

        let wanted = min(directorySize, maxDirectoryBytes)
        let bytes: [UInt8]
        if directoryStart >= tailStart {
            let from = Int(directoryStart - tailStart)
            bytes = Array(tail[from..<min(tail.count, from + Int(wanted))])
        } else {
            bytes = [UInt8](try await read(directoryStart...(directoryStart + wanted - 1)))
        }
        return ZipListing(entries: parse(bytes), totalEntries: Int(count))
    }

    private static func parse(_ bytes: [UInt8]) -> [ZipEntry] {
        var entries: [ZipEntry] = []
        var at = 0
        while at + 46 <= bytes.count, signature(bytes, at) == 0x0201_4b50 {
            let flags = int(bytes, at + 8, 2)
            var compressed = int(bytes, at + 20, 4)
            var size = int(bytes, at + 24, 4)
            let nameLength = Int(int(bytes, at + 28, 2))
            let extraLength = Int(int(bytes, at + 30, 2))
            let next = at + 46 + nameLength + extraLength + Int(int(bytes, at + 32, 2))
            guard next <= bytes.count else { break }
            let nameBytes = bytes[(at + 46)..<(at + 46 + nameLength)]
            let utf8 = flags & 0x800 != 0 ? String(decoding: nameBytes, as: UTF8.self) : String(bytes: nameBytes, encoding: .utf8)
            let name = (utf8 ?? String(nameBytes.map { Character(UnicodeScalar($0)) })).replacingOccurrences(of: "\\", with: "/")

            // Zip64 keeps the real sizes in an extra field, only for those that didn't fit.
            var extra = at + 46 + nameLength
            let extraEnd = extra + extraLength
            while extra + 4 <= extraEnd {
                let fieldEnd = extra + 4 + Int(int(bytes, extra + 2, 2))
                if int(bytes, extra, 2) == 1, fieldEnd <= extraEnd {
                    var value = extra + 4
                    if size == 0xFFFF_FFFF, value + 8 <= fieldEnd { size = int(bytes, value, 8); value += 8 }
                    if compressed == 0xFFFF_FFFF, value + 8 <= fieldEnd { compressed = int(bytes, value, 8) }
                }
                extra = fieldEnd
            }
            if !name.isEmpty {
                entries.append(ZipEntry(path: name, size: size, compressedSize: compressed, isFolder: name.hasSuffix("/")))
            }
            at = next
        }
        return entries
    }

    private static func signature(_ bytes: [UInt8], _ at: Int) -> Int64 { int(bytes, at, 4) }

    private static func int(_ bytes: [UInt8], _ at: Int, _ length: Int) -> Int64 {
        guard at >= 0, at + length <= bytes.count else { return -1 }
        var value: UInt64 = 0
        for i in 0..<length { value |= UInt64(bytes[at + i]) << (8 * UInt64(i)) }
        return Int64(bitPattern: value)
    }
}
