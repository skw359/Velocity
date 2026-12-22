import Foundation

/// Drive-relative paths the way the server writes them: `/` or `/Photos/2024`.
public enum RemotePath {
    public static func components(_ path: String) -> [String] {
        path.split(separator: "/").map(String.init).filter { $0 != "." }
    }

    public static func normalize(_ path: String) -> String {
        "/" + components(path).joined(separator: "/")
    }

    public static func join(_ folder: String, _ name: String) -> String {
        let base = normalize(folder)
        return base == "/" ? "/\(name)" : "\(base)/\(name)"
    }

    public static func parent(_ path: String) -> String {
        "/" + components(path).dropLast().joined(separator: "/")
    }

    public static func name(_ path: String) -> String {
        components(path).last ?? ""
    }

    public static func isInside(_ path: String, folder: String) -> Bool {
        let base = normalize(folder)
        let candidate = normalize(path)
        return base == "/" || candidate == base || candidate.hasPrefix(base + "/")
    }

    private static let unreserved = CharacterSet(charactersIn: "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~")

    /// Matches the server's `decodeURIComponent`. `URLComponents` would leave `+` alone, which
    /// Express reads as a space.
    public static func percentEncode(_ text: String) -> String {
        text.addingPercentEncoding(withAllowedCharacters: unreserved) ?? ""
    }

    public static func percentEncodePath(_ path: String) -> String {
        components(path).map(percentEncode).joined(separator: "/")
    }

    /// Why a new name can't be used, or nil. The server refuses the first group itself; the rest
    /// would be hidden from every listing or unusable on a Windows drive.
    public static func problem(withNewName name: String) -> String? {
        let trimmed = name.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.isEmpty { return "Enter a name." }
        if trimmed == "." || trimmed == ".." { return "That name can’t be used." }
        if trimmed.contains(where: { "/\\".contains($0) }) { return "Names can’t contain slashes." }
        if trimmed.contains(where: { "<>:\"|?*".contains($0) || $0.isNewline }) {
            return "Names can’t contain < > : \" | ? or *."
        }
        if trimmed.hasPrefix(".") { return "Names that start with a dot are hidden." }
        if trimmed.utf8.count > 255 { return "That name is too long." }
        return nil
    }
}

public struct FolderRef: Hashable, Codable, Sendable {
    public static let internalDrive = "internal"

    public var drive: String
    public var path: String

    public init(drive: String = FolderRef.internalDrive, path: String = "/") {
        self.drive = drive
        self.path = RemotePath.normalize(path)
    }

    public var isRoot: Bool { path == "/" }
    public var name: String { RemotePath.name(path) }
    public var parent: FolderRef { FolderRef(drive: drive, path: RemotePath.parent(path)) }

    public func appending(_ name: String) -> FolderRef {
        FolderRef(drive: drive, path: RemotePath.join(path, name))
    }

    /// Every folder from the drive's root down to this one.
    public var trail: [FolderRef] {
        var result = [FolderRef(drive: drive)]
        for component in RemotePath.components(path) {
            result.append(result[result.count - 1].appending(component))
        }
        return result
    }
}
