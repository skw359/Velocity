import SwiftUI
import VelocityKit

struct PreviewScreen: View {
    let items: [RemoteItem]
    @Environment(\.dismiss) private var dismiss
    @State private var current: RemoteItem.ID?
    @State private var actions: FileActions
    @State private var showsControls = true
    private let workspace: Workspace

    init(items: [RemoteItem], start: RemoteItem, workspace: Workspace) {
        self.items = items
        self.workspace = workspace
        _current = State(initialValue: start.id)
        _actions = State(initialValue: FileActions(workspace: workspace))
    }

    private var item: RemoteItem { items.first { $0.id == current } ?? items[0] }

    var body: some View {
        NavigationStack {
            Group {
                if items.count > 1 {
                    // Lazy, so a folder of thousands of photos only builds the pages near this one.
                    ScrollView(.horizontal) {
                        LazyHStack(spacing: 0) {
                            ForEach(items) { item in
                                ImagePreview(item: item, isCurrent: item.id == current) { showsControls.toggle() }
                                    .containerRelativeFrame([.horizontal, .vertical])
                            }
                        }
                        .scrollTargetLayout()
                    }
                    .scrollTargetBehavior(.paging)
                    .scrollPosition(id: $current)
                    .scrollIndicators(.hidden)
                } else {
                    page(items[0])
                }
            }
            .ignoresSafeArea(edges: item.kind == .image ? .all : [])
            .background(item.kind == .image ? Color.black : Color(.systemBackground))
            .navigationTitle(item.name)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar(showsControls ? .visible : .hidden, for: .navigationBar, .bottomBar)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Done") { dismiss() } }
                ToolbarItem(placement: .primaryAction) {
                    Menu { ItemMenu(items: [item], actions: actions) } label: { Label("Actions", systemImage: "ellipsis.circle") }
                }
                if items.count > 1 {
                    ToolbarItem(placement: .bottomBar) {
                        Text("\((items.firstIndex { $0.id == current } ?? 0) + 1) of \(items.count)").font(.footnote).foregroundStyle(.secondary)
                    }
                }
            }
        }
        .environment(workspace)
        .fileActions(actions)
        .onChange(of: workspace.revision(of: item.folder)) { Task { await closeIfGone() } }
        .overlay(alignment: .bottom) {
            if let notice = workspace.notice {
                Text(notice.text).font(.callout).padding().background(.regularMaterial, in: Capsule()).padding(.bottom, 60)
            }
        }
    }

    /// After it was deleted, moved or renamed from here.
    private func closeIfGone() async {
        let shown = item
        if let listed = try? await workspace.client.list(shown.folder), !listed.contains(where: { $0.name == shown.name }) { dismiss() }
    }

    @ViewBuilder private func page(_ item: RemoteItem) -> some View {
        switch item.kind {
        case .image: ImagePreview(item: item, isCurrent: true) { showsControls.toggle() }
        case .video, .audio:
            if FileKind.isPlayable(item.name) {
                MediaPreview(item: item)
            } else {
                NoPreview(item: item, actions: actions, reason: "iOS can’t play this format. Another app might.")
            }
        case .pdf: LocalPreview(item: item) { PDFPreview(url: $0) }
        case .document: LocalPreview(item: item) { QuickLookPreview(url: $0) }
        case .code, .text: TextPreview(item: item, actions: actions)
        case .archive: ArchivePreview(item: item, actions: actions)
        case .folder, .other: NoPreview(item: item, actions: actions)
        }
    }
}

/// Fetches the whole file, showing how far along it is, then hands it to a viewer.
struct LocalPreview<Content: View>: View {
    let item: RemoteItem
    @ViewBuilder let content: (URL) -> Content
    @Environment(Workspace.self) private var workspace
    @State private var file: LocalFile?
    @State private var error: Error?

    var body: some View {
        Group {
            if let file {
                content(file.url).safeAreaInset(edge: .top, spacing: 0) { SavedCopyNote(savedAt: file.savedAt) }
            } else if let error {
                LoadFailure(error: error, retry: load)
            } else {
                FetchProgress(item: item)
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .task(id: item.versionKey) { await load() }
    }

    private func load() async {
        error = nil
        do { file = try await workspace.localFile(for: item) } catch where !error.isCancellation {
            self.error = error
            workspace.note(error)
        } catch {}
    }
}

struct FetchProgress: View {
    let item: RemoteItem
    @Environment(Workspace.self) private var workspace

    var body: some View {
        VStack(spacing: 12) {
            if let fraction = workspace.previews.progress[item.versionKey] {
                ProgressView(value: fraction).frame(maxWidth: 200)
                Text("\(fraction.formatted(.percent.precision(.fractionLength(0)))) of \(ByteFormat.string(item.size ?? 0))")
                    .font(.caption).foregroundStyle(.secondary)
            } else {
                ProgressView()
            }
        }
        .accessibilityElement(children: .combine)
        .accessibilityLabel("Loading \(item.name)")
    }
}

struct SavedCopyNote: View {
    let savedAt: Date?

    var body: some View {
        if let savedAt {
            Text("Copy saved \(savedAt.formatted(date: .abbreviated, time: .shortened)). The one on your server may be newer.")
                .font(.caption)
                .multilineTextAlignment(.center)
                .frame(maxWidth: .infinity)
                .padding(8)
                .background(.bar)
        }
    }
}

/// For what can't be shown: what it is, and what can still be done with it.
struct NoPreview: View {
    let item: RemoteItem
    let actions: FileActions
    var reason = "There’s no preview for this kind of file."
    @Environment(Workspace.self) private var workspace

    var body: some View {
        ScrollView {
            VStack(spacing: 16) {
                KindIcon(kind: item.kind, size: 96)
                Text(item.name).font(.headline).multilineTextAlignment(.center)
                Text(item.summary).font(.subheadline).foregroundStyle(.secondary)
                Text(reason).font(.callout).foregroundStyle(.secondary).multilineTextAlignment(.center)
                VStack(spacing: 10) {
                    Button { actions.send([item]) } label: { Label("Open in Another App", systemImage: "square.and.arrow.up").frame(maxWidth: .infinity) }
                        .buttonStyle(.borderedProminent)
                    Button { actions.download([item]) } label: { Label("Download", systemImage: "arrow.down.circle").frame(maxWidth: .infinity) }
                        .buttonStyle(.bordered)
                }
                .frame(maxWidth: 280)
            }
            .padding(24)
            .frame(maxWidth: .infinity)
        }
    }
}
