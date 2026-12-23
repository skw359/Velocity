import SwiftUI
import VelocityKit

struct InfoView: View {
    let items: [RemoteItem]
    @Environment(Workspace.self) private var workspace
    @Environment(\.dismiss) private var dismiss
    @State private var info: ItemInfo?
    @State private var selection: SelectionInfo?
    @State private var error: Error?

    var body: some View {
        NavigationStack {
            List {
                if let item = items.first, items.count == 1 {
                    HStack(spacing: 14) {
                        Thumbnail(item: item, size: 56)
                        Text(item.name).font(.headline).textSelection(.enabled)
                    }
                    if let info {
                        LabeledContent("Size", value: "\(ByteFormat.string(info.size)) (\(info.size.formatted()) bytes)")
                        if item.isFolder { LabeledContent("Contains", value: "\(info.count.formatted()) items") }
                        if let created = info.created { LabeledContent("Created", value: created.formatted()) }
                        if let modified = info.modified { LabeledContent("Modified", value: modified.formatted()) }
                    } else { waiting }
                    LabeledContent("Drive", value: workspace.driveTitle(item.drive))
                    LabeledContent("Folder", value: item.folder.path).textSelection(.enabled)
                    LabeledContent("Your access", value: workspace.canWrite(item.drive) ? "Read and write" : "Read-only")
                    if let entry = workspace.offline.entry(for: item) {
                        LabeledContent("Kept offline", value: entry.savedAt.formatted())
                        if workspace.offlineState(of: item) == .outdated {
                            Label("The file on your server has changed since.", systemImage: "arrow.triangle.2.circlepath").foregroundStyle(.orange)
                        }
                    }
                } else if let selection {
                    LabeledContent("Selected", value: "\(selection.files.formatted()) files, \(selection.folders.formatted()) folders")
                    LabeledContent("Total size", value: ByteFormat.string(selection.size))
                    LabeledContent("Everything inside", value: "\(selection.count.formatted()) items")
                } else { waiting }
            }
            .navigationTitle("Info")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } } }
            .task { await load() }
        }
        .presentationDetents([.medium, .large])
    }

    @ViewBuilder private var waiting: some View {
        if let error { Text(error.localizedDescription).foregroundStyle(.secondary) } else { ProgressView().frame(maxWidth: .infinity) }
    }

    private func load() async {
        do {
            if items.count == 1 { info = try await workspace.client.info(items[0]) } else { selection = try await workspace.client.info(items) }
        } catch where !error.isCancellation {
            self.error = error
            workspace.note(error)
        } catch {}
    }
}
