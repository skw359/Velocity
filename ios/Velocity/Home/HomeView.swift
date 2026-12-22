import SwiftUI
import VelocityKit

struct HomeView: View {
    let workspace: Workspace
    @Environment(Navigator.self) private var navigator
    @State private var actions: FileActions
    @State private var usage: [String: StorageUsage] = [:]

    init(workspace: Workspace) {
        self.workspace = workspace
        _actions = State(initialValue: FileActions(workspace: workspace))
    }

    private var recents: [QuickAccess.Recent] { workspace.quickAccess?.recent ?? [] }
    private var pins: [QuickAccess.Pin] { workspace.quickAccess?.pinned ?? [] }
    private var uploads: [UploadRecord] { workspace.uploads.unfinished }
    private var downloads: [DownloadRecord] { workspace.downloads.records.filter(\.state.isUnfinished) }

    var body: some View {
        NavigationStack {
            List {
                if !uploads.isEmpty || !downloads.isEmpty {
                    Section("Transfers") {
                        ForEach(uploads.prefix(3)) { UploadRow(record: $0) }
                        ForEach(downloads.prefix(3)) { DownloadRow(record: $0) }
                        Button("Show All Activity") { navigator.tab = .activity }
                    }
                }
                Section("Storage") {
                    ForEach(workspace.drives) { drive in
                        Button { navigator.show(FolderRef(drive: drive.id)) } label: { DriveCard(drive: drive, usage: usage[drive.id]) }
                            .buttonStyle(.plain)
                    }
                    if workspace.drives.isEmpty {
                        if let error = workspace.connectionError {
                            Text(error.localizedDescription).foregroundStyle(.secondary)
                            Button("Try Again") { Task { await load() } }
                        } else {
                            Text(workspace.isOnline ? "Loading…" : "Not available offline").foregroundStyle(.secondary)
                        }
                    }
                }
                if !pins.isEmpty {
                    Section("Pinned") {
                        ForEach(pins) { pin in
                            Button { navigator.show(pin.folder) } label: {
                                Label {
                                    VStack(alignment: .leading) {
                                        Text(pin.folder.isRoot ? workspace.driveTitle(pin.drive) : pin.name).foregroundStyle(.primary)
                                        if pin.missing { Text("No longer there").font(.caption).foregroundStyle(.secondary) }
                                    }
                                } icon: { Image(systemName: pin.missing ? "questionmark.folder" : "folder.fill") }
                            }
                            .disabled(pin.missing)
                            .swipeActions {
                                Button { Task { await workspace.togglePin(pin.folder) } } label: { Label("Unpin", systemImage: "pin.slash") }
                            }
                        }
                    }
                }
                Section("Recent Files") {
                    if recents.isEmpty {
                        Text("Files you open show up here.").foregroundStyle(.secondary)
                    }
                    ForEach(recents) { recent in
                        FileRow(item: recent.item, detail: workspace.title(of: recent.item.folder)) { actions.open(recent.item, among: recents.map(\.item)) }
                            .contextMenu {
                                Button { navigator.show(recent.item.folder) } label: { Label("Show in Folder", systemImage: "folder") }
                                ItemMenu(items: [recent.item], actions: actions)
                            }
                            .swipeActions {
                                Button { forget(recent.item) } label: { Label("Remove from Recents", systemImage: "eye.slash") }
                            }
                    }
                    if !recents.isEmpty { Button("Clear Recents") { forget(nil) } }
                }
            }
            .navigationTitle("Home")
            .refreshable { await load() }
            .task(id: workspace.drives) { await loadUsage() }
        }
        .fileActions(actions)
    }

    private func load() async {
        await workspace.refreshAccount()
        await loadUsage()
    }

    private func loadUsage() async {
        for drive in workspace.drives {
            if let value = try? await workspace.client.storage(drive: drive.id) { usage[drive.id] = value }
        }
    }

    private func forget(_ item: RemoteItem?) {
        Task {
            do { workspace.setQuickAccess(try await workspace.client.forgetRecent(item)) } catch { workspace.report(error) }
        }
    }
}

struct DriveCard: View {
    let drive: Drive
    let usage: StorageUsage?

    var body: some View {
        HStack(spacing: 14) {
            Image(systemName: drive.symbol).font(.title2).foregroundStyle(.tint).frame(width: 34).accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 6) {
                Text(drive.title).font(.headline)
                if let usage {
                    ProgressView(value: usage.fraction).tint(usage.fraction > 0.9 ? .red : .accentColor).accessibilityHidden(true)
                    Text("\(ByteFormat.string(usage.free)) free of \(ByteFormat.string(usage.total))").font(.caption).foregroundStyle(.secondary)
                }
            }
        }
        .padding(.vertical, 4)
        .frame(maxWidth: .infinity, alignment: .leading)
        .contentShape(Rectangle())
        .accessibilityElement(children: .combine)
    }
}
