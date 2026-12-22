import SwiftUI
import VelocityKit

struct TrashView: View {
    @Environment(Workspace.self) private var workspace
    @State private var trash: TrashList?
    @State private var error: Error?
    @State private var working: Set<String> = []
    @State private var deleting: TrashItem?
    @State private var asksToEmpty = false

    var body: some View {
        List {
            if let trash, !trash.items.isEmpty {
                Section {
                    ForEach(trash.items) { row($0) }
                } footer: { Text(trash.retentionDays > 0 ? "Items are deleted for good \(trash.retentionDays) days after they came here." : "Items stay here until you delete them.") }
            }
        }
        .overlay {
            if trash == nil {
                if let error { LoadFailure(error: error, retry: load) } else { ProgressView() }
            } else if trash?.items.isEmpty == true {
                ContentUnavailableView("Trash Is Empty", systemImage: "trash")
            }
        }
        .navigationTitle("Trash")
        .toolbar {
            if trash?.items.isEmpty == false {
                ToolbarItem(placement: .topBarTrailing) { Button("Empty", role: .destructive) { asksToEmpty = true } }
            }
        }
        .task(id: workspace.changeCount) { await load() }
        .refreshable { await load() }
        .confirmationDialog("Permanently delete “\(deleting?.name ?? "")”?",
                            isPresented: Binding(get: { deleting != nil }, set: { if !$0 { deleting = nil } }),
                            titleVisibility: .visible, presenting: deleting) { item in
            Button("Delete Forever", role: .destructive) { act(item) { try await workspace.client.deleteForever(item) } }
        } message: { _ in Text("This removes it from your server and can’t be undone.") }
        .confirmationDialog("Permanently delete everything in the Trash?", isPresented: $asksToEmpty, titleVisibility: .visible) {
            Button("Empty Trash", role: .destructive) { empty() }
        } message: { Text("\(trash?.items.count ?? 0) items are removed from your server. This can’t be undone.") }
    }

    private func row(_ item: TrashItem) -> some View {
        HStack(spacing: 12) {
            KindIcon(kind: item.itemType == .folder ? .folder : FileKind.of(item.name))
            VStack(alignment: .leading, spacing: 2) {
                Text(item.name).lineLimit(1).truncationMode(.middle)
                Text("\(item.driveName ?? workspace.driveTitle(item.drive)) \(item.originalPath)").font(.caption).foregroundStyle(.secondary).lineLimit(1)
                Text("\(item.wasReplaced ? "Replaced" : "Deleted") \(item.deletedAt.formatted(.relative(presentation: .named)))"
                    + (item.size.map { " · \(ByteFormat.string($0))" } ?? "")).font(.caption).foregroundStyle(.secondary)
                if !item.available { Text("Its drive isn’t connected").font(.caption).foregroundStyle(.orange) }
            }
            Spacer(minLength: 0)
            if working.contains(item.id) {
                ProgressView()
            } else {
                Button("Restore") { restore(item) }.buttonStyle(.bordered).disabled(!item.available || !workspace.canWrite(item.drive))
            }
        }
        .swipeActions { Button("Delete Forever") { deleting = item }.tint(.red) }
    }

    private func load() async {
        do {
            trash = try await workspace.client.trash()
            error = nil
        } catch where !error.isCancellation {
            self.error = error
            workspace.note(error)
        } catch {}
    }

    private func restore(_ item: TrashItem) {
        act(item) {
            let restored = try await workspace.client.restore(item)
            workspace.changed([FolderRef(drive: item.drive, path: item.originalPath)])
            workspace.show(restored.name == item.name ? "Restored “\(item.name)”" : "Restored as “\(restored.name)”")
        }
    }

    private func act(_ item: TrashItem, _ body: @escaping () async throws -> Void) {
        working.insert(item.id)
        Task {
            do { try await body() } catch { workspace.report(error) }
            working.remove(item.id)
            await load()
        }
    }

    private func empty() {
        Task {
            do { try await workspace.client.emptyTrash() } catch { workspace.report(error) }
            await load()
        }
    }
}
