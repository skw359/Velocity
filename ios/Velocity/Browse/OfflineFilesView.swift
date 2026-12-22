import SwiftUI
import VelocityKit

/// Files kept on this phone. Works without a connection, and removing one leaves the server alone.
struct OfflineFilesView: View {
    let workspace: Workspace
    @State private var actions: FileActions
    @State private var asksToRemoveAll = false
    /// What the server has now, for telling which copies are out of date.
    @State private var current: [String: RemoteItem] = [:]

    init(workspace: Workspace) {
        self.workspace = workspace
        _actions = State(initialValue: FileActions(workspace: workspace))
    }

    private var entries: [OfflineEntry] {
        _ = workspace.offlineRevision
        return workspace.offline.all()
    }

    var body: some View {
        List {
            if !entries.isEmpty {
                Section {
                    ForEach(entries) { entry in
                        let item = current[entry.id] ?? entry.item
                        FileRow(item: item, detail: "\(ByteFormat.string(entry.size)) · saved \(entry.savedAt.formatted(date: .abbreviated, time: .shortened))") {
                            actions.open(item, among: entries.map { current[$0.id] ?? $0.item })
                        }
                        .contextMenu { ItemMenu(items: [item], actions: actions) }
                        .swipeActions {
                            Button("Remove") { workspace.removeOffline([item]) }.tint(.red)
                            if workspace.offlineState(of: item) == .outdated { Button("Update") { actions.keepOffline([item]) }.tint(.blue) }
                        }
                    }
                } footer: {
                    Text("\(ByteFormat.string(workspace.offline.totalSize)) on this iPhone. Removing a copy here never deletes the file on your server.")
                }
            }
        }
        .overlay {
            if entries.isEmpty {
                ContentUnavailableView("No Offline Files", systemImage: "arrow.down.circle",
                                       description: Text("Touch and hold a file and choose Keep Offline to open it without a connection."))
            }
        }
        .navigationTitle("On This iPhone")
        .toolbar {
            if !entries.isEmpty {
                ToolbarItem(placement: .topBarTrailing) {
                    Menu {
                        let outdated = entries.compactMap { current[$0.id] }.filter { workspace.offlineState(of: $0) == .outdated }
                        if !outdated.isEmpty { Button("Update \(outdated.count) Out-of-Date") { actions.keepOffline(outdated) } }
                        Button("Remove All Copies", role: .destructive) { asksToRemoveAll = true }
                    } label: { Label("Options", systemImage: "ellipsis.circle") }
                }
            }
        }
        .confirmationDialog("Remove all offline copies?", isPresented: $asksToRemoveAll, titleVisibility: .visible) {
            Button("Remove All", role: .destructive) { workspace.removeOffline(entries.map(\.item)) }
        } message: { Text("The files on your server stay where they are.") }
        .task(id: workspace.isOnline) { await check() }
        .refreshable { await check() }
        .fileActions(actions)
    }

    private func check() async {
        guard workspace.isOnline else { return }
        for folder in Set(entries.map(\.item.folder)) {
            guard let listed = try? await workspace.client.list(folder) else { continue }
            for item in listed where workspace.offline.entry(for: item) != nil { current[item.id] = item }
        }
    }
}
