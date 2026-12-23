import PhotosUI
import SwiftUI
import UniformTypeIdentifiers
import VelocityKit

@MainActor @Observable
final class FolderModel {
    let folder: FolderRef
    private(set) var items: [RemoteItem]?
    private(set) var visible: [RemoteItem] = []
    private(set) var error: Error?

    var order = ItemSort() { didSet { arrange() } }
    var filter: FileKind? { didSet { arrange() } }
    var text = "" { didSet { arrange() } }
    private var arranging: Task<Void, Never>?

    init(folder: FolderRef) { self.folder = folder }

    var kinds: [FileKind] {
        let present = Set((items ?? []).map(\.kind))
        return FileKind.allCases.filter(present.contains)
    }

    func load(_ workspace: Workspace) async {
        do {
            let loaded = try await workspace.client.list(folder)
            if loaded != items {
                items = loaded
                arrange()
            }
            error = nil
        } catch where !error.isCancellation {
            self.error = error
            workspace.note(error)
        } catch {}
    }

    /// Off the main thread: sorting ten thousand names the way Finder does takes a while.
    private func arrange() {
        arranging?.cancel()
        let items = items ?? [], order = order, filter = filter, text = text.trimmingCharacters(in: .whitespaces)
        arranging = Task {
            let result = await Task.detached(priority: .userInitiated) {
                order.sorted(items.filter { item in
                    (filter == nil || item.kind == filter) && (text.isEmpty || item.name.localizedStandardContains(text))
                })
            }.value
            if !Task.isCancelled { visible = result }
        }
    }
}

struct FolderView: View {
    let folder: FolderRef
    let workspace: Workspace
    @Environment(Navigator.self) private var navigator
    @AppStorage(Preference.browseAsGrid) private var asGrid = false
    @AppStorage(Preference.sortOrder) private var storedOrder = Data()

    @State private var model: FolderModel
    @State private var actions: FileActions
    @State private var selection: Set<String>?
    @State private var isImporting = false
    @State private var isPickingPhotos = false
    @State private var photos: [PhotosPickerItem] = []
    @State private var naming: NewItem?
    @State private var newName = ""

    private enum NewItem { case folder, file }

    init(folder: FolderRef, workspace: Workspace) {
        self.folder = folder
        self.workspace = workspace
        _model = State(initialValue: FolderModel(folder: folder))
        _actions = State(initialValue: FileActions(workspace: workspace))
    }

    private var selected: [RemoteItem] { model.visible.filter { selection?.contains($0.id) == true } }
    private var canWrite: Bool { workspace.canWrite(folder.drive) }

    var body: some View {
        @Bindable var model = model
        content
            .overlay { placeholder }
            .navigationTitle(selection.map { $0.isEmpty ? "Select Items" : "\($0.count) Selected" } ?? workspace.title(of: folder))
            .navigationBarTitleDisplayMode(.inline)
            .navigationBarBackButtonHidden(selection != nil)
            .toolbarTitleMenu {
                ForEach(folder.trail.dropLast().reversed(), id: \.self) { parent in
                    Button { navigator.show(parent) } label: { Label(workspace.title(of: parent), systemImage: parent.isRoot ? "internaldrive" : "folder") }
                }
            }
            .searchable(text: $model.text, prompt: "Filter this folder")
            .autocorrectionDisabled()
            .toolbar { toolbar }
            .refreshable { await model.load(workspace) }
            .task(id: workspace.revision(of: folder)) { await model.load(workspace) }
            .onAppear {
                if let order = try? JSONDecoder().decode(ItemSort.self, from: storedOrder) { model.order = order }
            }
            .onChange(of: model.order) { _, order in storedOrder = (try? JSONEncoder().encode(order)) ?? Data() }
            .onChange(of: model.items) { _, items in
                if let selection { self.selection = selection.intersection((items ?? []).map(\.id)) }
            }
            .fileImporter(isPresented: $isImporting, allowedContentTypes: [.item, .folder], allowsMultipleSelection: true) { result in
                switch result {
                case .success(let urls): Task { await actions.upload(urls, to: folder) }
                case .failure(let error): workspace.report(error)
                }
            }
            .photosPicker(isPresented: $isPickingPhotos, selection: $photos, matching: .any(of: [.images, .videos]),
                          preferredItemEncoding: .current)
            .onChange(of: photos) { _, chosen in
                guard !chosen.isEmpty else { return }
                photos = []
                Task { await uploadPhotos(chosen) }
            }
            .alert(naming == .file ? "New Text File" : "New Folder", isPresented: Binding(get: { naming != nil }, set: { if !$0 { naming = nil } })) {
                TextField("Name", text: $newName)
                Button("Cancel", role: .cancel) {}
                Button("Create") { [naming] in
                    let name = newName.trimmingCharacters(in: .whitespaces)
                    if naming == .file { actions.createFile(name, in: folder) } else { actions.createFolder(name, in: folder) }
                }
            }
            .fileActions(actions)
    }

    @ViewBuilder private var content: some View {
        if asGrid {
            ScrollView {
                LazyVGrid(columns: [GridItem(.adaptive(minimum: 100), spacing: 14, alignment: .top)], spacing: 18) {
                    ForEach(model.visible) { item in
                        FileTile(item: item, isSelected: selection.map { $0.contains(item.id) }) { tap(item) }
                            .contextMenu { if selection == nil { menu(item) } }
                    }
                }
                .padding()
            }
        } else {
            List(model.visible) { item in
                FileRow(item: item, isSelected: selection.map { $0.contains(item.id) }) { tap(item) }
                    .contextMenu { if selection == nil { menu(item) } }
                    .swipeActions(edge: .trailing) {
                        if canWrite, selection == nil {
                            Button { actions.deleting = [item] } label: { Label("Delete", systemImage: "trash") }.tint(.red)
                            Button { actions.askToRename(item) } label: { Label("Rename", systemImage: "pencil") }.tint(.orange)
                        }
                    }
                    .swipeActions(edge: .leading) {
                        if selection == nil {
                            Button { actions.sheet = .share([item]) } label: { Label("Share Link", systemImage: "link") }.tint(.blue)
                        }
                    }
            }
            .listStyle(.plain)
        }
    }

    @ViewBuilder private func menu(_ item: RemoteItem) -> some View {
        Button { selection = [item.id] } label: { Label("Select", systemImage: "checkmark.circle") }
        ItemMenu(items: [item], actions: actions)
    }

    @ViewBuilder private var placeholder: some View {
        if model.items == nil {
            if let error = model.error { LoadFailure(error: error) { await model.load(workspace) } } else { ProgressView() }
        } else if model.items?.isEmpty == true {
            ContentUnavailableView("Empty Folder", systemImage: "folder", description: Text(canWrite ? "Use + to add files." : "There’s nothing here."))
        } else if model.visible.isEmpty, !model.text.isEmpty {
            ContentUnavailableView.search(text: model.text)
        }
    }

    @ToolbarContentBuilder private var toolbar: some ToolbarContent {
        if selection != nil {
            ToolbarItem(placement: .topBarLeading) {
                Button(selected.count == model.visible.count ? "Deselect All" : "Select All") {
                    selection = selected.count == model.visible.count ? [] : Set(model.visible.map(\.id))
                }
            }
            ToolbarItem(placement: .topBarTrailing) { Button("Done") { selection = nil }.fontWeight(.semibold) }
            ToolbarItemGroup(placement: .bottomBar) {
                Button { actions.sheet = .share(selected) } label: { Label("Share Link", systemImage: "link") }.disabled(selected.isEmpty)
                Spacer()
                Button { actions.download(selected) } label: { Label("Download", systemImage: "arrow.down.circle") }.disabled(selected.isEmpty)
                Spacer()
                if canWrite {
                    Button { actions.sheet = .destination(.move, selected) } label: { Label("Move", systemImage: "folder") }.disabled(selected.isEmpty)
                    Spacer()
                    Button { actions.deleting = selected } label: { Label("Delete", systemImage: "trash") }.disabled(selected.isEmpty)
                    Spacer()
                }
                Menu { ItemMenu(items: selected, actions: actions) } label: { Label("More", systemImage: "ellipsis.circle") }.disabled(selected.isEmpty)
            }
        } else {
            if canWrite {
                ToolbarItem(placement: .topBarTrailing) {
                    Menu {
                        Button { isPickingPhotos = true } label: { Label("Upload Photos", systemImage: "photo.on.rectangle") }
                        Button { isImporting = true } label: { Label("Upload Files or Folders", systemImage: "doc.badge.plus") }
                        Divider()
                        Button { newName = ""; naming = .folder } label: { Label("New Folder", systemImage: "folder.badge.plus") }
                        Button { newName = ""; naming = .file } label: { Label("New Text File", systemImage: "square.and.pencil") }
                    } label: {
                        if workspace.uploads.isPreparing { ProgressView() } else { Label("Add", systemImage: "plus") }
                    }
                }
            }
            ToolbarItem(placement: .topBarTrailing) {
                Menu {
                    Button { selection = [] } label: { Label("Select", systemImage: "checkmark.circle") }
                    Section {
                        Picker("View", selection: $asGrid) {
                            Label("List", systemImage: "list.bullet").tag(false)
                            Label("Grid", systemImage: "square.grid.2x2").tag(true)
                        }
                    }
                    Section("Sort By") {
                        ForEach(SortKey.allCases, id: \.self) { key in
                            Button { sort(key) } label: {
                                if model.order.key == key {
                                    Label(key.title, systemImage: model.order.ascending ? "chevron.up" : "chevron.down")
                                } else {
                                    Text(key.title)
                                }
                            }
                        }
                    }
                    if model.kinds.count > 1 {
                        Menu {
                            Picker("Show", selection: Bindable(model).filter) {
                                Text("Everything").tag(FileKind?.none)
                                ForEach(model.kinds, id: \.self) { Text($0.title).tag(FileKind?.some($0)) }
                            }
                        } label: { Label(model.filter.map { "Only \($0.title)" } ?? "Filter", systemImage: "line.3.horizontal.decrease.circle") }
                    }
                    Section {
                        Button { Task { await workspace.togglePin(folder) } } label: {
                            workspace.isPinned(folder) ? Label("Unpin This Folder", systemImage: "pin.slash") : Label("Pin This Folder", systemImage: "pin")
                        }
                        if canWrite, !folder.isRoot {
                            Button {
                                actions.sheet = .request(RemoteItem(name: folder.name, type: .folder, folder: folder.parent))
                            } label: { Label("Request Files Here…", systemImage: "tray.and.arrow.down") }
                        }
                    }
                } label: { Label("Options", systemImage: model.filter == nil ? "ellipsis.circle" : "ellipsis.circle.fill") }
            }
        }
    }

    private func sort(_ key: SortKey) {
        // Newest and largest first are what those are nearly always wanted for.
        model.order = model.order.key == key ? ItemSort(key: key, ascending: !model.order.ascending)
            : ItemSort(key: key, ascending: key == .name || key == .kind)
    }

    private func tap(_ item: RemoteItem) {
        if var chosen = selection {
            if chosen.remove(item.id) == nil { chosen.insert(item.id) }
            selection = chosen
        } else if item.isFolder {
            navigator.browsePath.append(.folder(item.asFolder))
        } else {
            actions.open(item, among: model.visible)
        }
    }

    /// `.current` encoding asks Photos for the original rather than a converted JPEG.
    private func uploadPhotos(_ chosen: [PhotosPickerItem]) async {
        var urls: [URL] = []
        var failures = 0
        for item in chosen {
            do {
                if let file = try await item.loadTransferable(type: PickedFile.self) { urls.append(file.url) } else { failures += 1 }
            } catch { failures += 1 }
        }
        if failures > 0 { workspace.show("\(failures) \(failures == 1 ? "item" : "items") couldn’t be read from Photos.", .failure) }
        if !urls.isEmpty { await actions.upload(urls, to: folder, removingOriginals: true) }
    }
}

extension SortKey {
    var title: String {
        switch self {
        case .name: return "Name"
        case .modified: return "Date Modified"
        case .size: return "Size"
        case .kind: return "Kind"
        }
    }
}

/// A photo or video copied out of the picker as a file, never held in memory.
struct PickedFile: Transferable {
    let url: URL

    static var transferRepresentation: some TransferRepresentation {
        FileRepresentation(importedContentType: .item) { received in
            // A folder of its own, so two photos with the same name don't collide.
            let folder = FileManager.default.temporaryDirectory.appendingPathComponent("picked-\(UUID().uuidString)")
            try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
            let copy = folder.appendingPathComponent(received.file.lastPathComponent)
            try FileManager.default.copyItem(at: received.file, to: copy)
            return PickedFile(url: copy)
        }
    }
}
