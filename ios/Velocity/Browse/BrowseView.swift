import SwiftUI
import VelocityKit

struct BrowseView: View {
    let workspace: Workspace
    @Environment(Navigator.self) private var navigator

    var body: some View {
        @Bindable var navigator = navigator
        NavigationStack(path: $navigator.browsePath) {
            List {
                Section("Locations") {
                    if workspace.drives.isEmpty {
                        if let error = workspace.connectionError {
                            Text(error.localizedDescription).foregroundStyle(.secondary)
                            Button("Try Again") { Task { await workspace.refreshAccount() } }
                        } else {
                            ProgressView()
                        }
                    }
                    ForEach(workspace.drives) { drive in
                        NavigationLink(value: BrowsePlace.folder(FolderRef(drive: drive.id))) {
                            Label {
                                VStack(alignment: .leading) {
                                    Text(drive.title)
                                    if !workspace.canWrite(drive.id) {
                                        Text("Read-only").font(.caption).foregroundStyle(.secondary)
                                    }
                                }
                            } icon: { Image(systemName: drive.symbol) }
                        }
                    }
                }
                if let pins = workspace.quickAccess?.pinned.filter({ !$0.missing }), !pins.isEmpty {
                    Section("Pinned") {
                        ForEach(pins) { pin in
                            NavigationLink(value: BrowsePlace.folder(pin.folder)) {
                                Label(pin.folder.isRoot ? workspace.driveTitle(pin.drive) : pin.name, systemImage: "pin")
                            }
                        }
                    }
                }
                Section {
                    NavigationLink(value: BrowsePlace.offline) { Label("On This iPhone", systemImage: "iphone") }
                    NavigationLink(value: BrowsePlace.shares) { Label("Shared Links", systemImage: "link") }
                    NavigationLink(value: BrowsePlace.trash) { Label("Trash", systemImage: "trash") }
                }
            }
            .navigationTitle("Browse")
            .refreshable { await workspace.refreshAccount() }
            .navigationDestination(for: BrowsePlace.self) { place in
                switch place {
                case .folder(let folder): FolderView(folder: folder, workspace: workspace)
                case .trash: TrashView()
                case .shares: SharedLinksView()
                case .offline: OfflineFilesView(workspace: workspace)
                }
            }
        }
    }
}
