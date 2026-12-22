import Foundation

public enum FileKind: String, CaseIterable, Sendable, Codable {
    case folder, image, video, audio, pdf, document, code, text, archive, other

    private static let table: [FileKind: Set<String>] = [
        .image: ["jpg", "jpeg", "png", "gif", "bmp", "webp", "heic", "heif", "tif", "tiff", "avif", "cr3", "cr2", "dng", "nef", "arw"],
        .video: ["mp4", "mov", "m4v", "mkv", "avi", "webm", "wmv", "flv", "mpg", "mpeg", "3gp"],
        .audio: ["mp3", "m4a", "wav", "ogg", "flac", "aac", "caf", "opus", "aiff", "aif", "wma", "mid", "midi"],
        .pdf: ["pdf"],
        .document: ["doc", "docx", "xls", "xlsx", "ppt", "pptx", "pages", "numbers", "key", "rtf", "rtfd", "odt", "ods", "odp"],
        .code: ["js", "jsx", "ts", "tsx", "mjs", "py", "html", "htm", "xml", "svg", "css", "scss", "swift", "json", "sh", "bash",
                "yaml", "yml", "toml", "java", "kt", "c", "h", "cpp", "hpp", "cc", "cs", "go", "rs", "rb", "php", "sql", "ps1", "bat", "m", "mm", "lua", "r"],
        .text: ["txt", "md", "markdown", "log", "ini", "cfg", "conf", "csv", "tsv", "srt", "vtt", "properties"],
        .archive: ["zip", "gz", "tgz", "tar", "tar.gz", "rar", "7z", "bz2", "xz"],
    ]

    private static let byExtension: [String: FileKind] = {
        var map: [String: FileKind] = [:]
        for (kind, extensions) in table { for ext in extensions { map[ext] = kind } }
        return map
    }()

    public static func fileExtension(_ name: String) -> String {
        let lower = name.lowercased()
        if lower.hasSuffix(".tar.gz") { return "tar.gz" }
        guard let dot = lower.lastIndex(of: "."), dot != lower.startIndex else { return "" }
        return String(lower[lower.index(after: dot)...])
    }

    public static func of(_ name: String) -> FileKind {
        byExtension[fileExtension(name)] ?? .other
    }

    public var isTextual: Bool { self == .code || self == .text }

    public static func isHEIC(_ name: String) -> Bool { ["heic", "heif"].contains(fileExtension(name)) }
    public static func isCameraRaw(_ name: String) -> Bool { ["cr3", "cr2", "dng", "nef", "arw"].contains(fileExtension(name)) }

    /// Containers AVFoundation opens. The rest get the "open in another app" fallback.
    public static func isPlayable(_ name: String) -> Bool {
        ["mp4", "mov", "m4v", "3gp", "mp3", "m4a", "wav", "flac", "aac", "caf", "aiff", "aif"].contains(fileExtension(name))
    }

    /// What the server's Extract operation accepts (`archiveKind` in archive-extract.js).
    public static func canExtract(_ name: String) -> Bool {
        let lower = name.lowercased()
        return lower.hasSuffix(".zip") || lower.hasSuffix(".gz")
    }

    /// The server refuses to compress a file that is already an archive.
    public static func canCompress(_ name: String, isFolder: Bool) -> Bool {
        isFolder || of(name) != .archive
    }
}

public enum ByteFormat {
    /// Same 1024-based units as the web client, so both show the same size.
    public static func string(_ bytes: Int64, decimals: Int = 1) -> String {
        guard bytes > 0 else { return "0 Bytes" }
        let units = ["Bytes", "KB", "MB", "GB", "TB", "PB"]
        var value = Double(bytes)
        var unit = 0
        while value >= 1024, unit < units.count - 1 {
            value /= 1024
            unit += 1
        }
        let digits = unit == 0 || value == value.rounded() ? 0 : decimals
        return String(format: "%.\(digits)f", value) + " " + units[unit]
    }
}
