import SwiftUI
import UIKit
import VelocityKit

/// What can be done to files, from wherever they are shown: a folder, search results, recents.
/// Each screen has one of these, and `fileActions` presents whatever it asks for.
@MainActor @Observable
final class FileActions {
    enum Sheet: Identifiable {
        case info([RemoteItem])
        case share([RemoteItem])
        case request(RemoteItem)
        case destination(OperationType, [RemoteItem])
        case conflicts(ConflictQuestion)
        case export(URL)
        case send([URL])

        var id: String {
            switch self {
            case .info(let items): return "info" + (items.first?.id ?? "")
            case .share(let items): return "share" + (items.first?.id ?? "")
            case .request(let item): return "request" + item.id
            case .destination(let type, _): return type.rawValue
            case .conflicts(let question): return question.id.uuidString
            case .export(let url): return "export" + url.path
            case .send(let urls): return "send" + (urls.first?.path ?? "")
            }
        }
    }

    struct Preview: Identifiable {
        let id = UUID()
        let items: [RemoteItem]
        let start: RemoteItem
    }

    let workspace: Workspace
    var sheet: Sheet?
    var preview: Preview?
    var renaming: RemoteItem?
    var newName = ""
    var deleting: [RemoteItem]?
    /// Set while a file is fetched before it can be handed to another app.
    private(set) var fetching: String?
    private var fetchTask: Task<Void, Never>?

    init(workspace: Workspace) { self.workspace = workspace }

    private func after(_ body: @escaping () async -> Void) { Task { await body() } }

    // MARK: Opening

    func open(_ item: RemoteItem, among items: [RemoteItem]) {
        // Paging only makes sense through pictures; anything else opens by itself.
        let pages = item.kind == .image ? items.filter { $0.kind == .image } : [item]
        preview = Preview(items: pages.contains(item) ? pages : [item], start: item)
        workspace.opened(item)
    }

    // MARK: Changing

    func askToRename(_ item: RemoteItem) {
        newName = item.name
        renaming = item
    }

    func rename() {
        guard let item = renaming else { return }
        let name = newName.trimmingCharacters(in: .whitespaces)
        guard name != item.name else { return }
        if let problem = RemotePath.problem(withNewName: name) { workspace.show(problem, .failure); return }
        after { await self.workspace.operations.run(.rename(item, to: name), title: "Rename", folders: [item.folder]) }
    }

    func delete(_ items: [RemoteItem]) {
        let what = items.count == 1 ? "“\(items[0].name)”" : "\(items.count) items"
        after {
            await self.workspace.operations.run(.delete(items), title: "Delete", success: "Moved \(what) to the Trash", folders: Set(items.map(\.folder)))
        }
    }

    func duplicate(_ items: [RemoteItem]) {
        after { await self.workspace.operations.run(.duplicate(items), title: "Duplicate", folders: Set(items.map(\.folder))) }
    }

    func compress(_ items: [RemoteItem]) {
        guard let folder = items.first?.folder else { return }
        after { await self.workspace.operations.run(.compress(items, into: folder), title: "Compress", success: "Archive created", folders: [folder]) }
    }

    func extract(_ item: RemoteItem) {
        after { await self.workspace.operations.run(.extract([item]), title: "Extract", success: "Extracted “\(item.name)”", folders: [item.folder]) }
    }

    func transfer(_ type: OperationType, _ items: [RemoteItem], to folder: FolderRef) {
        after {
            // The sheet that chose the folder has to be gone before another can appear.
            try? await Task.sleep(for: .milliseconds(400))
            guard type == .copy || !items.allSatisfy({ $0.folder == folder }) else {
                self.workspace.show("Already in that folder.", .failure)
                return
            }
            guard let choices = await self.resolveConflicts(Set(items.map(\.name)).sorted(), in: folder) else { return }
            let request = OperationRequest.transfer(type, items, to: folder, choices: choices)
            guard !request.items.isEmpty else { return }
            let done = type == .copy ? "Copied" : "Moved"
            let what = request.items.count == 1 ? "“\(request.items[0].name)”" : "\(request.items.count) items"
            await self.workspace.operations.run(request, title: type == .copy ? "Copy" : "Move",
                                                success: "\(done) \(what) to \(self.workspace.title(of: folder))",
                                                folders: Set(items.map(\.folder)).union([folder]))
        }
    }

    /// Nil when the user backed out, or the question couldn't be asked.
    private func resolveConflicts(_ names: [String], in folder: FolderRef) async -> [String: ConflictChoice]? {
        do {
            let found = try await workspace.client.conflicts(in: folder, names: names)
            return found.conflicts.isEmpty ? [:] : await ask(found, folder)
        } catch {
            workspace.report(error)
            return nil
        }
    }

    private func ask(_ found: NameConflicts, _ folder: FolderRef) async -> [String: ConflictChoice]? {
        await withCheckedContinuation { continuation in
            sheet = .conflicts(ConflictQuestion(conflicts: found.conflicts, folder: folder) { continuation.resume(returning: $0) })
        }
    }

    func createFolder(_ name: String, in folder: FolderRef) { create(.createFolder(name, in: folder), name, folder) }

    func createFile(_ name: String, in folder: FolderRef) {
        let name = FileKind.fileExtension(name).isEmpty ? name + ".txt" : name
        create(.createFile(name, in: folder), name, folder)
    }

    private func create(_ request: OperationRequest, _ name: String, _ folder: FolderRef) {
        if let problem = RemotePath.problem(withNewName: name) { workspace.show(problem, .failure); return }
        after { await self.workspace.operations.run(request, title: "Create “\(name)”", folders: [folder]) }
    }

    // MARK: Uploading

    func upload(_ urls: [URL], to folder: FolderRef, removingOriginals: Bool = false) async {
        var staged: [UploadSource] = []
        do {
            staged = try await workspace.uploads.stage(urls)
            if removingOriginals { for url in urls { try? FileManager.default.removeItem(at: url) } }
            guard !staged.isEmpty else { workspace.show("There’s nothing to upload in there.", .failure); return }
            let found = try await workspace.client.conflicts(in: folder, names: Set(staged.map(\.topLevelName)).sorted())
            var choices: [String: ConflictChoice] = [:]
            if !found.conflicts.isEmpty {
                guard let answer = await ask(found, folder) else { workspace.uploads.folder.discard(staged); return }
                choices = answer
            }
            let batch = UploadBatch(sources: staged, destination: folder, choices: choices, conflicts: found)
            workspace.uploads.folder.discard(staged.filter { source in !batch.sources.contains { $0.file == source.file } })
            guard !batch.sources.isEmpty else { return }
            try await workspace.client.checkSpace(for: batch.operation)
            if !batch.foldersToReplace.isEmpty {
                let old = batch.foldersToReplace.map { RemoteItem(name: $0, type: .folder, folder: folder) }
                guard await workspace.operations.run(.delete(old), title: "Replace", folders: [folder]) else {
                    workspace.uploads.folder.discard(batch.sources)
                    return
                }
            }
            workspace.uploads.add(batch)
            workspace.show(batch.sources.count == 1 ? "Uploading “\(batch.sources[0].topLevelName)”" : "Uploading \(batch.sources.count) files")
        } catch {
            workspace.uploads.folder.discard(staged)
            workspace.report(error)
        }
    }

    // MARK: Copies on this phone

    func download(_ items: [RemoteItem], asOneZip: Bool = false) {
        workspace.downloads.add(items, purpose: .files, asOneZip: asOneZip)
        workspace.show(items.count == 1 ? "Downloading “\(items[0].name)”" : "Downloading \(items.count) items")
    }

    func keepOffline(_ items: [RemoteItem]) {
        workspace.downloads.add(items.filter { !$0.isFolder }, purpose: .offline)
        workspace.show("Saving for offline use")
    }

    /// Fetches a copy, then lets the user pick where in Files it goes.
    func saveToFiles(_ item: RemoteItem) { fetch([item]) { self.sheet = .export($0[0]) } }

    /// Fetches a copy, then opens the system share sheet with it.
    func send(_ items: [RemoteItem]) { fetch(items) { self.sheet = .send($0) } }

    private func fetch(_ items: [RemoteItem], then: @escaping ([URL]) -> Void) {
        fetchTask?.cancel()
        fetching = items.count == 1 ? items[0].name : "\(items.count) files"
        fetchTask = Task {
            defer { fetching = nil }
            do {
                var urls: [URL] = []
                for item in items { urls.append(try await workspace.localFile(for: item).url) }
                try Task.checkCancellation()
                then(urls)
            } catch { workspace.report(error) }
        }
    }

    func cancelFetch() { fetchTask?.cancel() }
}

struct LocalFile {
    let url: URL
    /// When the copy was made, if it may not be what's on the server now.
    var savedAt: Date?
}

extension Workspace {
    /// The file on this phone: the offline copy if it's current, else a fresh one, else, with no
    /// connection, the offline copy marked with its date.
    func localFile(for item: RemoteItem) async throws -> LocalFile {
        let entry = offline.entry(for: item)
        if let entry, offline.state(of: item) == .saved {
            return LocalFile(url: try namedCopy(of: entry), savedAt: isOnline ? nil : entry.savedAt)
        }
        do {
            return LocalFile(url: try await previews.file(item, client: client))
        } catch let error as VelocityError where error.isConnectivity {
            guard let entry else { throw error }
            return LocalFile(url: try namedCopy(of: entry), savedAt: entry.savedAt)
        }
    }

    /// Offline copies are stored under random names; other apps should see the real one. A hard
    /// link gives it that without a second copy of the data.
    private func namedCopy(of entry: OfflineEntry) throws -> URL {
        let stored = offline.url(for: entry)
        let folder = offline.linksFolder.appendingPathComponent(stored.deletingPathExtension().lastPathComponent)
        let link = folder.appendingPathComponent(entry.item.name.replacingOccurrences(of: ":", with: "-"))
        if !FileManager.default.fileExists(atPath: link.path) {
            try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
            try FileManager.default.linkItem(at: stored, to: link)
        }
        return link
    }
}

extension View {
    func fileActions(_ actions: FileActions) -> some View { modifier(FileActionsPresenter(actions: actions)) }
}

private struct FileActionsPresenter: ViewModifier {
    @Bindable var actions: FileActions

    func body(content: Content) -> some View {
        content
            .sheet(item: $actions.sheet) { sheet in
                switch sheet {
                case .info(let items): InfoView(items: items)
                case .share(let items): ShareView(items: items)
                case .request(let item): ShareView(items: [item], isRequest: true)
                case .conflicts(let question): ConflictSheet(question: question)
                case .export(let url): DocumentExporter(url: url).ignoresSafeArea()
                case .send(let urls): ActivitySheet(items: urls).ignoresSafeArea().presentationDetents([.medium, .large])
                case .destination(let type, let items):
                    if let account = actions.workspace.account {
                        FolderPicker(client: actions.workspace.client, account: account,
                                     title: type == .copy ? "Copy To" : "Move To", actionTitle: type == .copy ? "Copy" : "Move",
                                     start: items.first?.folder ?? FolderRef(), excluded: Set(items.filter(\.isFolder).map(\.asFolder)),
                                     onCancel: { actions.sheet = nil }) { folder in
                            actions.sheet = nil
                            actions.transfer(type, items, to: folder)
                        }
                    }
                }
            }
            .fullScreenCover(item: $actions.preview) { PreviewScreen(items: $0.items, start: $0.start, workspace: actions.workspace) }
            .onChange(of: actions.workspace.needsSignIn) { _, needed in
                if needed { actions.sheet = nil; actions.preview = nil }
            }
            .alert("Rename", isPresented: Binding(get: { actions.renaming != nil }, set: { if !$0 { actions.renaming = nil } })) {
                TextField("Name", text: $actions.newName).autocorrectionDisabled().textInputAutocapitalization(.never)
                Button("Cancel", role: .cancel) {}
                Button("Rename") { actions.rename() }
            }
            .confirmationDialog(deleteTitle, isPresented: Binding(get: { actions.deleting != nil }, set: { if !$0 { actions.deleting = nil } }),
                                titleVisibility: .visible, presenting: actions.deleting) { items in
                Button("Move to Trash", role: .destructive) { actions.delete(items) }
            } message: { _ in Text("You can restore it from the Trash on your server.") }
            .overlay {
                if let name = actions.fetching {
                    VStack(spacing: 14) {
                        ProgressView()
                        Text("Getting \(name)…").font(.callout).lineLimit(2).multilineTextAlignment(.center)
                        Button("Cancel") { actions.cancelFetch() }
                    }
                    .padding(24)
                    .frame(maxWidth: 260)
                    .background(.regularMaterial, in: RoundedRectangle(cornerRadius: 18))
                }
            }
    }

    private var deleteTitle: String {
        guard let items = actions.deleting else { return "" }
        return items.count == 1 ? "Delete “\(items[0].name)”?" : "Delete \(items.count) items?"
    }
}

/// The actions for one or more items, offering only what this account may do.
struct ItemMenu: View {
    let items: [RemoteItem]
    let actions: FileActions

    private var workspace: Workspace { actions.workspace }
    private var single: RemoteItem? { items.count == 1 ? items[0] : nil }
    private var files: [RemoteItem] { items.filter { !$0.isFolder } }
    private var writable: Bool { workspace.canWrite(items) }

    var body: some View {
        Section {
            if !items.isEmpty, files.count == items.count {
                Button { actions.send(files) } label: { Label("Share…", systemImage: "square.and.arrow.up") }
            }
            Button { actions.sheet = .share(items) } label: { Label("Share Link…", systemImage: "link") }
            if let single, single.isFolder, writable {
                Button { actions.sheet = .request(single) } label: { Label("Request Files…", systemImage: "tray.and.arrow.down") }
            }
        }
        Section {
            Button { actions.download(items) } label: {
                Label(single?.isFolder == true ? "Download as ZIP" : "Download", systemImage: "arrow.down.circle")
            }
            if items.count > 1 {
                Button { actions.download(items, asOneZip: true) } label: { Label("Download as One ZIP", systemImage: "doc.zipper") }
            }
            if let single, !single.isFolder {
                Button { actions.saveToFiles(single) } label: { Label("Save to Files…", systemImage: "folder") }
            }
            if files.count == items.count {
                if items.allSatisfy({ workspace.offlineState(of: $0) == .saved }) {
                    Button { workspace.removeOffline(items) } label: { Label("Remove Offline Copy", systemImage: "iphone.slash") }
                } else {
                    Button { actions.keepOffline(items) } label: { Label("Keep Offline", systemImage: "arrow.down.to.line") }
                }
            }
        }
        if writable {
            Section {
                if let single {
                    Button { actions.askToRename(single) } label: { Label("Rename…", systemImage: "pencil") }
                }
                Button { actions.duplicate(items) } label: { Label("Duplicate", systemImage: "plus.square.on.square") }
                Button { actions.sheet = .destination(.move, items) } label: { Label("Move…", systemImage: "folder.badge.gearshape") }
            }
        }
        Section {
            Button { actions.sheet = .destination(.copy, items) } label: { Label("Copy To…", systemImage: "doc.on.doc") }
            if writable, let single, !single.isFolder, FileKind.canExtract(single.name) {
                Button { actions.extract(single) } label: { Label("Extract", systemImage: "archivebox") }
            }
            if writable, items.allSatisfy({ FileKind.canCompress($0.name, isFolder: $0.isFolder) }) {
                Button { actions.compress(items) } label: { Label("Compress", systemImage: "archivebox") }
            }
            if let single, single.isFolder {
                Button { Task { await workspace.togglePin(single.asFolder) } } label: {
                    workspace.isPinned(single.asFolder) ? Label("Unpin", systemImage: "pin.slash") : Label("Pin", systemImage: "pin")
                }
            }
            Button { actions.sheet = .info(items) } label: { Label("Get Info", systemImage: "info.circle") }
        }
        if writable {
            Section {
                Button(role: .destructive) { actions.deleting = items } label: { Label("Delete", systemImage: "trash") }
            }
        }
    }
}

struct ActivitySheet: UIViewControllerRepresentable {
    let items: [Any]

    func makeUIViewController(context: Context) -> UIActivityViewController {
        UIActivityViewController(activityItems: items, applicationActivities: nil)
    }

    func updateUIViewController(_ controller: UIActivityViewController, context: Context) {}
}

struct DocumentExporter: UIViewControllerRepresentable {
    let url: URL

    func makeUIViewController(context: Context) -> UIDocumentPickerViewController {
        UIDocumentPickerViewController(forExporting: [url], asCopy: true)
    }

    func updateUIViewController(_ controller: UIDocumentPickerViewController, context: Context) {}
}
