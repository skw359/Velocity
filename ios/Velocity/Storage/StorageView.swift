import SwiftUI
import VelocityKit

/// What fills a drive, folder by folder, largest first.
struct StorageView: View {
    let folder: FolderRef
    let workspace: Workspace
    @Environment(Navigator.self) private var navigator
    @State private var entries: [Entry] = []
    @State private var totals: DiskUsageEvent.Totals?
    @State private var isMeasuring = true
    @State private var error: Error?
    @State private var actions: FileActions

    struct Entry: Identifiable, Sendable, Hashable {
        let name: String
        let type: ItemType
        var size: Int64?
        var id: String { name }
    }

    init(folder: FolderRef, workspace: Workspace) {
        self.folder = folder
        self.workspace = workspace
        _actions = State(initialValue: FileActions(workspace: workspace))
    }

    private var total: Int64 { entries.reduce(0) { $0 + ($1.size ?? 0) } + (totals?.hiddenSize ?? 0) }
    private var ranked: [Entry] { entries.sorted { ($0.size ?? -1) > ($1.size ?? -1) } }

    var body: some View {
        List {
            if folder.isRoot, let disk = totals?.disk {
                Section("Whole Disk") {
                    ProgressView(value: Double(disk.used), total: Double(max(disk.total, 1)))
                    LabeledContent("Used", value: "\(ByteFormat.string(disk.used)) of \(ByteFormat.string(disk.total))")
                }
            }
            Section {
                if !entries.isEmpty { UsageMap(entries: ranked, total: total).frame(height: 220).listRowInsets(EdgeInsets()) }
                LabeledContent(isMeasuring ? "Measuring…" : "In this folder", value: ByteFormat.string(total))
                if let trash = totals?.trashSize, trash > 0 { LabeledContent("In the Trash", value: ByteFormat.string(trash)) }
            }
            Section("Largest First") {
                if let error { Text(error.localizedDescription).foregroundStyle(.secondary) }
                if !isMeasuring, entries.isEmpty, error == nil { Text("Nothing here.").foregroundStyle(.secondary) }
                ForEach(ranked) { entry in
                    let item = RemoteItem(name: entry.name, type: entry.type, folder: folder, size: entry.size)
                    Group {
                        if entry.type == .folder {
                            NavigationLink(value: item.asFolder) { row(entry, item) }
                        } else {
                            Button { actions.open(item, among: [item]) } label: { row(entry, item) }.buttonStyle(.plain)
                        }
                    }
                    .contextMenu {
                        Button { navigator.show(entry.type == .folder ? item.asFolder : folder) } label: { Label("Show in Browse", systemImage: "folder") }
                        ItemMenu(items: [item], actions: actions)
                    }
                }
            }
        }
        .navigationTitle(workspace.title(of: folder))
        .navigationBarTitleDisplayMode(.inline)
        .task(id: workspace.revision(of: folder)) { await measure() }
        .refreshable { await measure() }
        .fileActions(actions)
    }

    private func row(_ entry: Entry, _ item: RemoteItem) -> some View {
        HStack(spacing: 12) {
            KindIcon(kind: item.kind, size: 32)
            Text(entry.name).lineLimit(1).truncationMode(.middle)
            Spacer()
            if let size = entry.size { Text(ByteFormat.string(size)).font(.callout.monospacedDigit()).foregroundStyle(.secondary) } else { ProgressView() }
        }
        .contentShape(Rectangle())
        .accessibilityElement(children: .combine)
    }

    private func measure() async {
        isMeasuring = true
        error = nil
        let (events, continuation) = AsyncStream.makeStream(of: DiskUsageEvent.self)
        let client = workspace.client, folder = folder
        let request = Task {
            defer { continuation.finish() }
            try await client.diskUsage(folder) { continuation.yield($0) }
        }
        await withTaskCancellationHandler {
            for await event in events {
                switch event {
                case .entries(let found): entries = found.map { Entry(name: $0.name, type: $0.type, size: $0.size) }
                case .size(let name, let bytes):
                    if let index = entries.firstIndex(where: { $0.name == name }) { entries[index].size = bytes }
                case .done(let result): totals = result
                case .unknown: break
                }
            }
        } onCancel: { request.cancel() }
        do { try await request.value } catch where !error.isCancellation {
            self.error = error
            workspace.note(error)
        } catch {}
        if !Task.isCancelled { isMeasuring = false }
    }
}

private struct UsageMap: View {
    let entries: [StorageView.Entry]
    let total: Int64

    var body: some View {
        GeometryReader { space in
            // Slivers under half a percent couldn't be told apart anyway.
            let shown = entries.filter { Double($0.size ?? 0) > Double(total) * 0.005 }.prefix(40)
            ForEach(Treemap.tiles(Array(shown), size: { $0.size ?? 0 }, width: space.size.width, height: space.size.height), id: \.item.id) { tile in
                RoundedRectangle(cornerRadius: 5)
                    .fill((tile.item.type == .folder ? FileKind.folder : FileKind.of(tile.item.name)).tint.opacity(0.28))
                    .overlay {
                        if tile.width > 64, tile.height > 34 {
                            VStack(spacing: 1) {
                                Text(tile.item.name).font(.caption2.weight(.medium)).lineLimit(1)
                                Text(ByteFormat.string(tile.item.size ?? 0)).font(.caption2).foregroundStyle(.secondary)
                            }
                            .padding(3)
                        }
                    }
                    .frame(width: max(0, tile.width - 2), height: max(0, tile.height - 2))
                    .position(x: tile.x + tile.width / 2, y: tile.y + tile.height / 2)
            }
        }
        .accessibilityHidden(true) // the list below says the same
    }
}

struct StorageOverview: View {
    let workspace: Workspace
    @State private var usage: [String: StorageUsage] = [:]

    var body: some View {
        List {
            Section {
                ForEach(workspace.drives) { drive in
                    NavigationLink(value: FolderRef(drive: drive.id)) { DriveCard(drive: drive, usage: usage[drive.id]) }
                }
            } footer: { Text("Open a drive to see what fills it.") }
            Section {
                NavigationLink { DuplicatesView(workspace: workspace) } label: { Label("Find Duplicates", systemImage: "square.on.square") }
                NavigationLink { TrashView() } label: { Label("Trash", systemImage: "trash") }
            }
        }
        .navigationTitle("Storage")
        .navigationDestination(for: FolderRef.self) { StorageView(folder: $0, workspace: workspace) }
        .task {
            for drive in workspace.drives { usage[drive.id] = try? await workspace.client.storage(drive: drive.id) }
        }
    }
}
