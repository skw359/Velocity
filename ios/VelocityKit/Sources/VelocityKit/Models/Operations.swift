import Foundation

public enum OperationType: String, TolerantEnum {
    case copy, move, duplicate, upload, extract, compress, delete, rename
    case createFolder = "create-folder"
    case createFile = "create-file"
    case unknown
    public static let fallback = OperationType.unknown
}

public enum OperationStatus: String, TolerantEnum {
    case pending, running, completed, failed, canceled, interrupted
    public static let fallback = OperationStatus.running

    public var isFinal: Bool { self != .pending && self != .running }
}

public enum ConflictChoice: String, Codable, Sendable, CaseIterable {
    case replace
    case keepBoth = "rename"
    case skip
}

public struct ServerOperation: Decodable, Identifiable, Hashable, Sendable {
    public struct Item: Decodable, Hashable, Identifiable, Sendable {
        public let id: String
        public let name: String?
        public let sourceDrive: String?
        public let sourcePath: String?
        public let targetName: String?
        public let relPath: String?
        public let size: Int64?
        public let bytesReceived: Int64?
        public let status: OperationStatus?
        public let error: String?
    }

    public let id: String
    public let type: OperationType
    public let status: OperationStatus
    public let destDrive: String?
    public let destPath: String?
    public let itemCount: Int
    public let completedCount: Int
    public let progress: Double
    public let message: String?
    public let error: String?
    public let clientId: String?
    public let createdAt: Date?
    public let finishedAt: Date?
    public let bytesDone: Int64?
    public let sizeTotal: Int64?
    public let items: [Item]?

    public var fraction: Double { min(1, max(0, progress / 100)) }

    /// The folders whose listing this operation changes.
    public var affectedFolders: Set<FolderRef> {
        var result = Set<FolderRef>()
        for item in items ?? [] where type != .copy && type != .upload {
            result.insert(FolderRef(drive: item.sourceDrive ?? FolderRef.internalDrive, path: item.sourcePath ?? "/"))
        }
        switch type {
        case .copy, .move, .upload, .compress:
            result.insert(FolderRef(drive: destDrive ?? FolderRef.internalDrive, path: destPath ?? "/"))
        default: break
        }
        return result
    }
}

public struct OperationRequest: Encodable, Sendable {
    public struct Item: Encodable, Hashable, Sendable {
        public var name: String
        public var sourceDrive: String
        public var sourcePath: String
        public var targetName: String?
        public var itemType: String?
        public var conflict: String?
        public var relPath: String?
        public var size: Int64?

        public init(name: String, folder: FolderRef, targetName: String? = nil, itemType: ItemType? = nil,
                    conflict: ConflictChoice? = nil, relPath: String? = nil, size: Int64? = nil) {
            self.name = name
            self.sourceDrive = folder.drive
            self.sourcePath = folder.path
            self.targetName = targetName
            self.itemType = itemType?.rawValue
            self.conflict = conflict?.rawValue
            self.relPath = relPath
            self.size = size
        }

        public init(_ item: RemoteItem, targetName: String? = nil, conflict: ConflictChoice? = nil) {
            self.init(name: item.name, folder: item.folder, targetName: targetName, itemType: item.type, conflict: conflict)
        }
    }

    public var type: String
    public var destDrive: String
    public var destPath: String
    public var items: [Item]
    public var clientId: String?
    /// Milliseconds the server may hold its answer for a quick operation to finish (at most 1000).
    public var wait: Int?

    public init(type: OperationType, destination: FolderRef, items: [Item], clientId: String? = nil, wait: Int? = nil) {
        self.type = type.rawValue
        self.destDrive = destination.drive
        self.destPath = destination.path
        self.items = items
        self.clientId = clientId
        self.wait = wait
    }

    public static func createFolder(_ name: String, in folder: FolderRef) -> OperationRequest {
        OperationRequest(type: .createFolder, destination: folder, items: [Item(name: name, folder: folder)])
    }

    public static func createFile(_ name: String, in folder: FolderRef) -> OperationRequest {
        OperationRequest(type: .createFile, destination: folder, items: [Item(name: name, folder: folder)])
    }

    public static func rename(_ item: RemoteItem, to name: String) -> OperationRequest {
        OperationRequest(type: .rename, destination: item.folder, items: [Item(item, targetName: name)])
    }

    public static func delete(_ items: [RemoteItem]) -> OperationRequest {
        onItems(.delete, items)
    }

    public static func duplicate(_ items: [RemoteItem]) -> OperationRequest {
        onItems(.duplicate, items)
    }

    public static func extract(_ items: [RemoteItem]) -> OperationRequest {
        onItems(.extract, items)
    }

    /// Several items go into one archive in `folder`; a single one gets its archive beside it.
    public static func compress(_ items: [RemoteItem], into folder: FolderRef) -> OperationRequest {
        OperationRequest(type: .compress, destination: folder, items: items.map { Item($0) })
    }

    /// Items chosen to be skipped are left out. The rest without a choice had no conflict.
    public static func transfer(_ type: OperationType, _ items: [RemoteItem], to destination: FolderRef,
                                choices: [String: ConflictChoice] = [:]) -> OperationRequest {
        OperationRequest(type: type, destination: destination, items: items.compactMap { item in
            let choice = choices[item.name]
            return choice == .skip ? nil : Item(item, conflict: choice)
        })
    }

    private static func onItems(_ type: OperationType, _ items: [RemoteItem]) -> OperationRequest {
        OperationRequest(type: type, destination: items.first?.folder ?? FolderRef(), items: items.map { Item($0) })
    }
}
