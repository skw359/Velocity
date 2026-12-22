import SwiftUI
import VelocityKit

@MainActor @Observable
final class SearchModel {
    var text = "" { didSet { if text != oldValue { schedule() } } }
    /// Nil searches every drive the account can read.
    var drive: String? { didSet { if drive != oldValue { schedule(after: .zero) } } }
    var kind: FileKind?
    private(set) var hits: [SearchHit] = []
    private(set) var isSearching = false
    private(set) var isTruncated = false
    private(set) var failedDrives: [String] = []
    private(set) var error: Error?
    private(set) var finishedText: String?

    @ObservationIgnored private var task: Task<Void, Never>?
    @ObservationIgnored private let workspace: Workspace

    init(workspace: Workspace) { self.workspace = workspace }

    var shown: [SearchHit] { kind == nil ? hits : hits.filter { $0.item.kind == kind } }
    var kinds: [FileKind] {
        let present = Set(hits.map(\.item.kind))
        return FileKind.allCases.filter(present.contains)
    }

    func schedule(after delay: Duration = .milliseconds(300)) {
        task?.cancel()
        let query = text.trimmingCharacters(in: .whitespaces)
        guard !query.isEmpty else {
            hits = []; isSearching = false; error = nil; finishedText = nil; isTruncated = false
            return
        }
        isSearching = true
        task = Task {
            try? await Task.sleep(for: delay)
            guard !Task.isCancelled else { return }
            await run(query)
        }
    }

    func rerun() async {
        schedule(after: .zero)
        await task?.value
    }

    private func run(_ query: String) async {
        error = nil
        // The old results stay up until the first new ones, so the list doesn't blink as you type.
        var fresh: [SearchHit] = []
        var known: Set<String> = []
        do {
            let events = SearchService(client: workspace.client)
                .search(SearchQuery(text: query, drive: drive ?? FolderRef.internalDrive, allDrives: drive == nil))
            for try await event in events {
                try Task.checkCancellation()
                switch event {
                case .results(let more):
                    fresh += more.filter { known.insert($0.id).inserted }
                    hits = fresh
                case .finished(let truncated, let failed):
                    hits = fresh
                    isTruncated = truncated
                    failedDrives = failed
                }
            }
            guard !Task.isCancelled else { return }
            finishedText = query
            isSearching = false
        } catch {
            guard !Task.isCancelled else { return }
            workspace.note(error)
            hits = fresh
            self.error = error
            isSearching = false
        }
    }
}

struct SearchView: View {
    let workspace: Workspace
    @Environment(Navigator.self) private var navigator
    @State private var model: SearchModel
    @State private var actions: FileActions

    init(workspace: Workspace) {
        self.workspace = workspace
        _model = State(initialValue: SearchModel(workspace: workspace))
        _actions = State(initialValue: FileActions(workspace: workspace))
    }

    var body: some View {
        @Bindable var model = model
        NavigationStack {
            List {
                if !model.hits.isEmpty {
                    Section {
                        ForEach(model.shown) { hit in row(hit) }
                    } footer: { footer }
                }
            }
            .listStyle(.plain)
            .overlay { placeholder }
            .navigationTitle("Search")
            .searchable(text: $model.text, placement: .navigationBarDrawer(displayMode: .always), prompt: "Names and contents")
            .autocorrectionDisabled()
            .textInputAutocapitalization(.never)
            .toolbar {
                if model.isSearching, !model.hits.isEmpty { ToolbarItem(placement: .topBarLeading) { ProgressView() } }
                ToolbarItem(placement: .topBarTrailing) {
                    Menu {
                        Picker("Where", selection: $model.drive) {
                            Text("All Drives").tag(String?.none)
                            ForEach(workspace.drives) { Text($0.title).tag(String?.some($0.id)) }
                        }
                        if model.kinds.count > 1 || model.kind != nil {
                            Picker("Show", selection: $model.kind) {
                                Text("Everything").tag(FileKind?.none)
                                ForEach(model.kinds, id: \.self) { Text($0.title).tag(FileKind?.some($0)) }
                            }
                        }
                    } label: {
                        Label("Filters", systemImage: model.drive == nil && model.kind == nil
                            ? "line.3.horizontal.decrease.circle" : "line.3.horizontal.decrease.circle.fill")
                    }
                }
            }
            .refreshable { await model.rerun() }
            .onChange(of: workspace.changeCount) { model.schedule(after: .milliseconds(600)) }
        }
        .fileActions(actions)
    }

    private func row(_ hit: SearchHit) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            FileRow(item: hit.item, detail: "\(workspace.driveTitle(hit.item.drive))\(hit.item.folder.isRoot ? "" : hit.item.folder.path)") {
                if hit.item.isFolder { navigator.show(hit.item.asFolder) } else { actions.open(hit.item, among: model.shown.map(\.item)) }
            }
            if let snippet = hit.snippet, !snippet.isEmpty {
                Text((hit.page.map { "Page \($0): " } ?? "") + "…\(snippet)…")
                    .font(.caption).foregroundStyle(.secondary).lineLimit(2).padding(.leading, 52)
            }
        }
        .contextMenu {
            Button { navigator.show(hit.item.folder) } label: { Label("Show in Folder", systemImage: "folder") }
            ItemMenu(items: [hit.item], actions: actions)
        }
    }

    @ViewBuilder private var footer: some View {
        VStack(alignment: .leading, spacing: 4) {
            if model.isTruncated { Text("Only the first \(model.hits.count) results are shown. Add a word to narrow it down.") }
            if !model.failedDrives.isEmpty {
                Text("Couldn’t search \(model.failedDrives.map(workspace.driveTitle).formatted(.list(type: .and))).")
            }
            if let error = model.error { Text(error.localizedDescription) }
        }
    }

    @ViewBuilder private var placeholder: some View {
        if model.hits.isEmpty {
            if let error = model.error {
                LoadFailure(error: error) { await model.rerun() }
            } else if model.isSearching {
                ProgressView()
            } else if let text = model.finishedText {
                ContentUnavailableView.search(text: text)
            } else {
                ContentUnavailableView("Search Your Server", systemImage: "magnifyingglass",
                                       description: Text("Finds files by name, and by the text inside documents."))
            }
        } else if model.shown.isEmpty {
            ContentUnavailableView("No \(model.kind?.title ?? "Results")", systemImage: "line.3.horizontal.decrease.circle")
        }
    }
}
