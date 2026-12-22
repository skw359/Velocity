import SwiftUI
import UIKit
import VelocityKit

/// Files fetched to be looked at. A cache: iOS may empty it, and the oldest go once it's large.
@MainActor @Observable
final class PreviewStore {
    private static let limit: Int64 = 500 * 1024 * 1024

    @ObservationIgnored private let folder: URL
    @ObservationIgnored private var fetches: [String: Task<URL, Error>] = [:]
    private(set) var progress: [String: Double] = [:]

    init(accountKey: String) {
        folder = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask)[0].appendingPathComponent("Previews/\(accountKey)")
        try? FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
    }

    /// Named after the exact version of the file, so a changed one is fetched anew. The file keeps
    /// its own name inside, which Quick Look and the share sheet show.
    private func location(_ item: RemoteItem) -> URL {
        folder.appendingPathComponent(StableHash.hex(item.versionKey), isDirectory: true)
            .appendingPathComponent(item.name.replacingOccurrences(of: ":", with: "-"))
    }

    func cached(_ item: RemoteItem) -> URL? {
        // Without a size or date there's no telling which version a copy is.
        guard item.size != nil || item.modified != nil else { return nil }
        let url = location(item)
        guard FileManager.default.fileExists(atPath: url.path) else { return nil }
        try? FileManager.default.setAttributes([.modificationDate: Date()], ofItemAtPath: url.deletingLastPathComponent().path)
        return url
    }

    func file(_ item: RemoteItem, client: VelocityClient) async throws -> URL {
        if let url = cached(item) { return url }
        let key = item.versionKey
        if let running = fetches[key] { return try await running.value }
        let destination = location(item)
        let throttle = Throttle()
        let task = Task {
            try await client.download(client.contentRequest(item), to: destination, expectedSize: item.size) { [weak self] received in
                guard let size = item.size, size > 0, throttle.allows() else { return }
                Task { @MainActor in if self?.fetches[key] != nil { self?.progress[key] = Double(received) / Double(size) } }
            }
            return destination
        }
        fetches[key] = task
        defer { fetches[key] = nil; progress[key] = nil }
        let url = try await withTaskCancellationHandler { try await task.value } onCancel: { task.cancel() }
        prune()
        return url
    }

    /// The JPEG inside a camera's raw file, as extracted by the server.
    func rawPreview(_ item: RemoteItem, client: VelocityClient) async throws -> URL {
        let url = location(item).appendingPathExtension("jpg")
        if FileManager.default.fileExists(atPath: url.path) { return url }
        try await client.downloadPreview(at: try await client.rawPreviewPath(item), to: url)
        return url
    }

    var size: Int64 { Self.contents(of: folder).reduce(0) { $0 + $1.size } }

    func clear() {
        for task in fetches.values { task.cancel() }
        try? FileManager.default.removeItem(at: folder)
        try? FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
    }

    private func prune() {
        let folder = folder
        Task.detached(priority: .background) {
            var entries = Self.contents(of: folder).sorted { $0.used < $1.used }
            var total = entries.reduce(0) { $0 + $1.size }
            while total > Self.limit, entries.count > 1 {
                let oldest = entries.removeFirst()
                try? FileManager.default.removeItem(at: oldest.url)
                total -= oldest.size
            }
        }
    }

    private nonisolated static func contents(of folder: URL) -> [(url: URL, size: Int64, used: Date)] {
        let keys: [URLResourceKey] = [.contentModificationDateKey]
        let entries = (try? FileManager.default.contentsOfDirectory(at: folder, includingPropertiesForKeys: keys)) ?? []
        return entries.map { entry in
            let files = (try? FileManager.default.contentsOfDirectory(at: entry, includingPropertiesForKeys: [.fileSizeKey])) ?? []
            let size = files.reduce(Int64(0)) { $0 + Int64((try? $1.resourceValues(forKeys: [.fileSizeKey]))?.fileSize ?? 0) }
            return (entry, size, (try? entry.resourceValues(forKeys: Set(keys)))?.contentModificationDate ?? .distantPast)
        }
    }
}

/// Small pictures for lists. The server makes them for images it can read; iPhone photos (HEIC),
/// which it can't, are made here from the whole file, and only on Wi-Fi.
@MainActor
final class ThumbnailStore {
    private static let largestLocalSource: Int64 = 20 * 1024 * 1024
    private let memory = NSCache<NSString, UIImage>()
    private let folder: URL
    private let limiter = AsyncLimiter(6)
    private var failed: Set<String> = []

    init(accountKey: String) {
        folder = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask)[0].appendingPathComponent("Thumbnails/\(accountKey)")
        try? FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        memory.countLimit = 1500
    }

    func cached(_ item: RemoteItem) -> UIImage? { memory.object(forKey: item.versionKey as NSString) }

    func image(for item: RemoteItem, workspace: Workspace) async -> UIImage? {
        guard item.kind == .image else { return nil }
        let key = item.versionKey
        if let image = cached(item) { return image }
        if failed.contains(key) { return nil }
        let file = folder.appendingPathComponent(StableHash.hex(key))
        let local = FileKind.isHEIC(item.name)
        if local, workspace.isExpensive || (item.size ?? .max) > Self.largestLocalSource, !FileManager.default.fileExists(atPath: file.path) { return nil }
        let client = workspace.client
        do {
            let image = try await limiter.run { () -> UIImage? in
                if let data = try? Data(contentsOf: file), let image = UIImage(data: data) { return image.preparingForDisplay() ?? image }
                if local {
                    let source = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
                    defer { try? FileManager.default.removeItem(at: source) }
                    try await client.download(client.contentRequest(item), to: source)
                    guard let image = ImageLoader.downsampled(source, maxPixels: 300) else { return nil }
                    try? image.jpegData(compressionQuality: 0.8)?.write(to: file)
                    return image
                }
                let data = try await client.thumbnail(item)
                guard let image = UIImage(data: data) else { return nil }
                try? data.write(to: file)
                return image.preparingForDisplay() ?? image
            }
            if let image { memory.setObject(image, forKey: key as NSString) } else { failed.insert(key) }
            return image
        } catch {
            // A picture the server can't read stays without one; a lost connection is worth another go.
            if !error.isCancellation, (error as? VelocityError)?.isConnectivity != true { failed.insert(key) }
            return nil
        }
    }

    func clear() {
        memory.removeAllObjects()
        failed = []
        try? FileManager.default.removeItem(at: folder)
        try? FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
    }
}

enum ImageLoader {
    /// Decodes at the size it will be shown: a 48-megapixel photo decoded whole takes 200 MB.
    static func downsampled(_ url: URL, maxPixels: CGFloat) -> UIImage? {
        guard let source = CGImageSourceCreateWithURL(url as CFURL, [kCGImageSourceShouldCache: false] as CFDictionary) else { return nil }
        let options: [CFString: Any] = [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceShouldCacheImmediately: true,
            kCGImageSourceThumbnailMaxPixelSize: maxPixels,
        ]
        return CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary).map { UIImage(cgImage: $0) }
    }
}

struct Thumbnail: View {
    let item: RemoteItem
    var size: CGFloat = 40
    @Environment(Workspace.self) private var workspace
    @State private var image: UIImage?

    var body: some View {
        ZStack {
            if let image = image ?? workspace.thumbnails.cached(item) {
                Image(uiImage: image).resizable().scaledToFill()
                    .frame(width: size, height: size)
                    .clipShape(RoundedRectangle(cornerRadius: size * 0.16))
                    .accessibilityHidden(true)
            } else {
                KindIcon(kind: item.kind, size: size)
            }
        }
        .task(id: item.versionKey) {
            image = nil
            image = await workspace.thumbnails.image(for: item, workspace: workspace)
        }
    }
}
