import SwiftUI
import VelocityKit

/// Chooses a folder on the server: where to upload, copy or move to.
struct FolderPicker: View {
    let client: VelocityClient
    let account: Account
    let title: String
    let actionTitle: String
    var start = FolderRef()
    /// Folders that can't be chosen or entered: those being moved or copied.
    var excluded: Set<FolderRef> = []
    var onCancel: () -> Void
    var onChoose: (FolderRef) -> Void

    @State private var path: [FolderRef] = []
    @State private var drives: [Drive] = []
    @State private var error: Error?

    var body: some View {
        NavigationStack(path: $path) {
            List {
                ForEach(drives.filter { account.canRead(drive: $0.id) }) { drive in
                    NavigationLink(value: FolderRef(drive: drive.id)) {
                        Label {
                            VStack(alignment: .leading) {
                                Text(drive.title)
                                if !account.canWrite(drive: drive.id) {
                                    Text("Read-only for your account").font(.caption).foregroundStyle(.secondary)
                                }
                            }
                        } icon: { Image(systemName: drive.symbol) }
                    }
                    .disabled(!account.canWrite(drive: drive.id))
                }
            }
            .overlay {
                if let error { LoadFailure(error: error, retry: load) } else if drives.isEmpty { ProgressView() }
            }
            .navigationTitle(title)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .cancellationAction) { Button("Cancel", action: onCancel) } }
            .navigationDestination(for: FolderRef.self) { folder in
                FolderPickerPage(client: client, folder: folder, driveTitle: drives.first { $0.id == folder.drive }?.title ?? "Drive",
                                 actionTitle: actionTitle, excluded: excluded, onCancel: onCancel, onChoose: onChoose)
            }
        }
        .task { await load() }
        .onAppear { if account.canWrite(drive: start.drive) { path = start.trail } }
    }

    private func load() async {
        do {
            drives = try await client.drives()
            error = nil
        } catch where !error.isCancellation {
            self.error = error
        } catch {}
    }
}

private struct FolderPickerPage: View {
    let client: VelocityClient
    let folder: FolderRef
    let driveTitle: String
    let actionTitle: String
    let excluded: Set<FolderRef>
    let onCancel: () -> Void
    let onChoose: (FolderRef) -> Void

    @State private var folders: [RemoteItem]?
    @State private var error: Error?
    @State private var isNaming = false
    @State private var newName = ""
    @State private var problem: String?

    var body: some View {
        List(folders ?? []) { item in
            NavigationLink(value: item.asFolder) {
                Label(item.name, systemImage: "folder")
            }
            .disabled(excluded.contains(item.asFolder))
        }
        .overlay {
            if let error, folders == nil {
                LoadFailure(error: error, retry: load)
            } else if folders == nil {
                ProgressView()
            } else if folders?.isEmpty == true {
                ContentUnavailableView("No Folders Here", systemImage: "folder")
            }
        }
        .navigationTitle(folder.isRoot ? driveTitle : folder.name)
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .cancellationAction) { Button("Cancel", action: onCancel) }
            ToolbarItem(placement: .confirmationAction) {
                Button(actionTitle) { onChoose(folder) }.disabled(folders == nil || excluded.contains(folder))
            }
            ToolbarItem(placement: .bottomBar) {
                Button { newName = ""; isNaming = true } label: { Label("New Folder", systemImage: "folder.badge.plus") }
                    .labelStyle(.titleAndIcon)
                    .disabled(folders == nil)
            }
        }
        .alert("New Folder", isPresented: $isNaming) {
            TextField("Name", text: $newName)
            Button("Cancel", role: .cancel) {}
            Button("Create") { Task { await create() } }
        }
        .alert("Couldn’t Create the Folder", isPresented: Binding(get: { problem != nil }, set: { if !$0 { problem = nil } })) {
            Button("OK") {}
        } message: { Text(problem ?? "") }
        .task { await load() }
        .refreshable { await load() }
    }

    private func load() async {
        do {
            let items = try await client.list(folder)
            folders = ItemSort().sorted(items.filter(\.isFolder))
            error = nil
        } catch where !error.isCancellation {
            self.error = error
        } catch {}
    }

    private func create() async {
        let name = newName.trimmingCharacters(in: .whitespaces)
        if let wrong = RemotePath.problem(withNewName: name) { problem = wrong; return }
        do {
            _ = try await client.run(.createFolder(name, in: folder))
            await load()
        } catch { problem = error.localizedDescription }
    }
}
