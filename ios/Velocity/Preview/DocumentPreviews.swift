import AVKit
import PDFKit
import QuickLook
import SwiftUI
import VelocityKit

/// Plays from the server as it goes, without downloading first; seeking asks for just that part.
struct MediaPreview: View {
    let item: RemoteItem
    @Environment(Workspace.self) private var workspace
    @State private var player: AVPlayer?
    @State private var problem: String?

    var body: some View {
        ZStack {
            if let problem {
                ContentUnavailableView("Can’t Play This", systemImage: "play.slash", description: Text(problem))
            } else if let player {
                PlayerView(player: player).ignoresSafeArea(edges: .bottom)
            } else {
                ProgressView()
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .task { await start() }
        .onDisappear { player?.pause() }
    }

    private func start() async {
        guard player == nil else { player?.play(); return }
        let asset: AVURLAsset
        if workspace.offlineState(of: item) == .saved || !workspace.isOnline, let file = try? await workspace.localFile(for: item) {
            asset = AVURLAsset(url: file.url)
        } else {
            let client = workspace.client
            do {
                // The player can't tell an ended session from a broken file, so that is asked first.
                _ = try await client.bytes(item, range: 0...0)
            } catch VelocityError.server(status: 416, _) {
                problem = "The file is empty."
                return
            } catch {
                workspace.note(error)
                problem = error.localizedDescription
                return
            }
            // The cookie is scoped to the server's host, so it goes nowhere else.
            asset = AVURLAsset(url: client.contentURL(item), options: [AVURLAssetHTTPCookiesKey: [client.mediaCookie()].compactMap { $0 }])
        }
        do {
            guard try await asset.load(.isPlayable) else {
                problem = "iOS doesn’t support the format inside this file. Another app might."
                return
            }
        } catch {
            problem = error.localizedDescription
            return
        }
        try? AVAudioSession.sharedInstance().setCategory(.playback)
        let player = AVPlayer(playerItem: AVPlayerItem(asset: asset))
        self.player = player
        player.play()
    }
}

private struct PlayerView: UIViewControllerRepresentable {
    let player: AVPlayer

    func makeUIViewController(context: Context) -> AVPlayerViewController {
        let controller = AVPlayerViewController()
        controller.player = player
        return controller
    }

    func updateUIViewController(_ controller: AVPlayerViewController, context: Context) {}
}

struct PDFPreview: UIViewRepresentable {
    let url: URL

    func makeUIView(context: Context) -> PDFView {
        let view = PDFView()
        view.autoScales = true
        view.displayMode = .singlePageContinuous
        view.document = PDFDocument(url: url)
        return view
    }

    func updateUIView(_ view: PDFView, context: Context) {}
}

struct QuickLookPreview: UIViewControllerRepresentable {
    let url: URL

    func makeCoordinator() -> Coordinator { Coordinator(url: url) }

    func makeUIViewController(context: Context) -> QLPreviewController {
        let controller = QLPreviewController()
        controller.dataSource = context.coordinator
        return controller
    }

    func updateUIViewController(_ controller: QLPreviewController, context: Context) {}

    final class Coordinator: NSObject, QLPreviewControllerDataSource {
        let url: URL
        init(url: URL) { self.url = url }
        func numberOfPreviewItems(in controller: QLPreviewController) -> Int { 1 }
        func previewController(_ controller: QLPreviewController, previewItemAt index: Int) -> QLPreviewItem { url as NSURL }
    }
}

struct ArchivePreview: View {
    let item: RemoteItem
    let actions: FileActions
    @Environment(Workspace.self) private var workspace
    @State private var listing: ZipListing?
    @State private var error: Error?

    private var isZip: Bool { FileKind.fileExtension(item.name) == "zip" }

    var body: some View {
        if isZip, let size = item.size {
            List {
                Section {
                    LabeledContent("Size", value: ByteFormat.string(size))
                    if let listing { LabeledContent("Items", value: listing.totalEntries.formatted()) }
                    if FileKind.canExtract(item.name), workspace.canWrite(item.drive) {
                        Button { actions.extract(item) } label: { Label("Extract Next to It", systemImage: "archivebox") }
                    }
                }
                Section("Contents") {
                    if let listing {
                        ForEach(listing.entries) { entry in
                            HStack {
                                Label(entry.path, systemImage: entry.isFolder ? "folder" : FileKind.of(entry.path).symbol).lineLimit(2)
                                Spacer()
                                if !entry.isFolder { Text(ByteFormat.string(entry.size)).font(.caption).foregroundStyle(.secondary) }
                            }
                        }
                        if listing.entries.count < listing.totalEntries {
                            Text("Showing the first \(listing.entries.count.formatted()).").foregroundStyle(.secondary)
                        }
                    } else if let error {
                        Text(error.localizedDescription).foregroundStyle(.secondary)
                    } else {
                        ProgressView().frame(maxWidth: .infinity)
                    }
                }
            }
            .task {
                let client = workspace.client
                do { listing = try await ZipReader.list(size: size) { try await client.bytes(item, range: $0) } } catch where !error.isCancellation {
                    self.error = error
                    workspace.note(error)
                } catch {}
            }
        } else {
            NoPreview(item: item, actions: actions, reason: FileKind.canExtract(item.name)
                ? "Extract it on your server to see what’s inside." : "Your server can’t open this kind of archive. Another app might.")
        }
    }
}
