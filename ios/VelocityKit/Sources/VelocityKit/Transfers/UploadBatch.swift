import Foundation

/// A local file chosen for upload. `relativePath` is where it goes below the destination:
/// `photo.jpg`, or `Trip/photo.jpg` for a file inside a chosen folder.
public struct UploadSource: Hashable, Sendable, Codable {
    public var file: URL
    public var relativePath: String
    public var size: Int64

    public init(file: URL, relativePath: String, size: Int64) {
        self.file = file
        self.relativePath = relativePath
        self.size = size
    }

    public var topLevelName: String { RemotePath.components(relativePath).first ?? relativePath }
}

public struct UploadBatch: Sendable {
    public let sources: [UploadSource]
    /// Whole folders to move to the trash first. Single files aren't listed: the server sets the
    /// old one aside itself, once the new one is complete.
    public let foldersToReplace: [String]
    public let operation: OperationRequest

    /// Applies the user's answer for each name that is already taken.
    public init(sources: [UploadSource], destination: FolderRef, choices: [String: ConflictChoice] = [:],
                conflicts: NameConflicts = NameConflicts(), clientId: String? = nil) {
        // Lowercased: the server may be on a filesystem that ignores case.
        var taken = Set(conflicts.existingNames.map { $0.lowercased() })
        for source in sources { taken.insert(source.topLevelName.lowercased()) }
        let folderNames = Set(sources.filter { RemotePath.components($0.relativePath).count > 1 }.map(\.topLevelName))

        var renamed: [String: String] = [:]
        for name in choices.keys.sorted() where choices[name] == .keepBoth {
            let free = Self.freeName(name, isFolder: folderNames.contains(name), taken: taken)
            taken.insert(free.lowercased())
            renamed[name] = free
        }

        self.sources = sources.compactMap { source in
            if choices[source.topLevelName] == .skip { return nil }
            guard let name = renamed[source.topLevelName] else { return source }
            var source = source
            source.relativePath = ([name] + RemotePath.components(source.relativePath).dropFirst()).joined(separator: "/")
            return source
        }
        foldersToReplace = conflicts.conflicts
            .filter { choices[$0.name] == .replace && ($0.type == .folder || folderNames.contains($0.name)) }
            .map(\.name)
        operation = OperationRequest(type: .upload, destination: destination, items: self.sources.map { source in
            OperationRequest.Item(name: RemotePath.name(source.relativePath), folder: destination,
                                  conflict: choices[source.topLevelName] == .replace ? .replace : nil,
                                  relPath: source.relativePath, size: source.size)
        }, clientId: clientId)
    }

    /// One queue entry a file, so each can be cancelled, retried and resumed by itself.
    public var records: [UploadRecord] {
        zip(sources, operation.items).map { source, item in
            UploadRecord(relativePath: source.relativePath, folder: FolderRef(drive: item.sourceDrive, path: item.sourcePath), size: source.size,
                         replaces: item.conflict == ConflictChoice.replace.rawValue, stagedName: source.file.lastPathComponent)
        }
    }

    /// `report.pdf` becomes `report-1.pdf`, as the server and the web client name copies.
    public static func freeName(_ name: String, isFolder: Bool, taken: Set<String>) -> String {
        let dot = isFolder ? nil : name.lastIndex(of: ".").flatMap { $0 == name.startIndex ? nil : $0 }
        let base = dot.map { String(name[..<$0]) } ?? name
        let suffix = dot.map { String(name[$0...]) } ?? ""
        var number = 1
        while taken.contains("\(base)-\(number)\(suffix)".lowercased()) { number += 1 }
        return "\(base)-\(number)\(suffix)"
    }

    /// Two chosen files with one name would overwrite each other, so later ones are renamed.
    public static func makingNamesUnique(_ sources: [UploadSource]) -> [UploadSource] {
        var taken = Set<String>()
        return sources.map { source in
            var source = source
            if taken.contains(source.relativePath.lowercased()) {
                let folder = RemotePath.components(source.relativePath).dropLast()
                let siblings = Set(taken.map { RemotePath.name($0) })
                let name = freeName(RemotePath.name(source.relativePath), isFolder: false, taken: siblings)
                source.relativePath = (folder + [name]).joined(separator: "/")
            }
            taken.insert(source.relativePath.lowercased())
            return source
        }
    }
}
