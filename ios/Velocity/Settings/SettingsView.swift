import SwiftUI
import VelocityKit

struct SettingsView: View {
    @Environment(Workspace.self) private var workspace
    @AppStorage(Preference.appearance) private var appearance = Appearance.system
    @AppStorage(Preference.uploadsOverCellular, store: AppGroup.defaults) private var uploadsOverCellular = true
    @AppStorage(Preference.downloadsOverCellular, store: AppGroup.defaults) private var downloadsOverCellular = true
    @State private var isLeaving = false
    @State private var cacheSize: Int64 = 0

    private var lock: AppLock { workspace.app.lock }
    private var server: ServerAddress { workspace.session.server }

    var body: some View {
        NavigationStack {
            List {
                Section {
                    NavigationLink { AccountView(workspace: workspace) } label: {
                        HStack(spacing: 14) {
                            AvatarView(version: workspace.account?.avatarAt, size: 48)
                            VStack(alignment: .leading) {
                                Text(workspace.session.username).font(.headline)
                                Text(workspace.account?.isOwner == true ? "Owner of \(server.displayName)" : server.displayName)
                                    .font(.subheadline).foregroundStyle(.secondary)
                            }
                        }
                    }
                }
                Section("Server") {
                    NavigationLink { ServerView(workspace: workspace) } label: { Label("Connection", systemImage: "network") }
                    NavigationLink { StorageOverview(workspace: workspace) } label: { Label("Storage", systemImage: "internaldrive") }
                    NavigationLink { SharedLinksView() } label: { Label("Shared Links", systemImage: "link") }
                    if workspace.account?.isOwner == true {
                        NavigationLink { PeopleView(workspace: workspace) } label: { Label("People", systemImage: "person.2") }
                    }
                }
                Section {
                    Toggle(isOn: Binding(get: { lock.isEnabled }, set: { on in Task { await lock.setEnabled(on) } })) {
                        Label("Require \(AppLock.methodName)", systemImage: "faceid")
                    }
                } header: { Text("Security") } footer: {
                    Text(lock.message ?? "Asks each time you come back to Velocity. This protects what’s on this iPhone; it doesn’t replace your password on the server.")
                }
                Section {
                    NavigationLink { OfflineFilesView(workspace: workspace) } label: {
                        LabeledContent {
                            Text(offlineSize)
                        } label: { Label("Offline Files", systemImage: "arrow.down.circle") }
                    }
                    Button {
                        workspace.previews.clear()
                        workspace.thumbnails.clear()
                        cacheSize = 0
                        workspace.show("Preview cache cleared")
                    } label: {
                        LabeledContent { Text(ByteFormat.string(cacheSize)) } label: { Label("Clear Preview Cache", systemImage: "eraser") }
                    }
                } header: { Text("On This iPhone") } footer: {
                    Text("Previews are kept to open faster. Clearing them doesn’t touch offline files or anything on your server.")
                }
                Section("Mobile Data") {
                    Toggle("Upload", isOn: $uploadsOverCellular).onChange(of: uploadsOverCellular) { workspace.uploads.connectionChanged() }
                    Toggle("Download", isOn: $downloadsOverCellular)
                }
                Section("Appearance") {
                    Picker("Theme", selection: $appearance) { ForEach(Appearance.allCases, id: \.self) { Text($0.title).tag($0) } }
                }
                Section {
                    Button("Sign Out or Switch Server", role: .destructive) { isLeaving = true }
                } footer: {
                    Text("Velocity for iOS \(Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "")")
                }
            }
            .navigationTitle("Settings")
            .task { cacheSize = workspace.previews.size }
            .signOutDialog(isPresented: $isLeaving, workspace: workspace)
        }
    }

    private var offlineSize: String {
        _ = workspace.offlineRevision
        return ByteFormat.string(workspace.offline.totalSize)
    }
}

struct AvatarView: View {
    let version: String?
    let size: CGFloat
    @Environment(Workspace.self) private var workspace
    @State private var image: UIImage?

    var body: some View {
        Group {
            if let image {
                Image(uiImage: image).resizable().scaledToFill()
            } else {
                Text(workspace.session.username.prefix(1).uppercased())
                    .font(.system(size: size * 0.45, weight: .semibold))
                    .foregroundStyle(.white)
                    .frame(width: size, height: size)
                    .background(Color.accentColor)
            }
        }
        .frame(width: size, height: size)
        .clipShape(Circle())
        .accessibilityHidden(true)
        .task(id: version) {
            guard let version else { image = nil; return }
            if let data = try? await workspace.client.avatar(version: version) { image = UIImage(data: data) }
        }
    }
}

struct ServerView: View {
    let workspace: Workspace
    @State private var result: String?
    @State private var isHealthy = false
    @State private var isTesting = false
    @State private var bandwidth: BandwidthTotals?
    @State private var cpu: CPUUsage?

    var body: some View {
        List {
            Section {
                LabeledContent("Address", value: workspace.session.server.displayName).textSelection(.enabled)
                Label(workspace.session.server.isSecure ? "Encrypted (HTTPS)" : "Not encrypted (HTTP)",
                      systemImage: workspace.session.server.isSecure ? "lock.fill" : "lock.open.fill")
                    .foregroundStyle(workspace.session.server.isSecure ? Color.green : Color.orange)
                LabeledContent("Network", value: workspace.isOnline ? (workspace.isExpensive ? "Mobile data or hotspot" : "Wi-Fi") : "Offline")
            } footer: {
                if !workspace.session.server.isSecure {
                    Text("Your password and files travel unencrypted. Use this only on a network you trust, or put your server behind HTTPS.")
                }
            }
            Section("Connection Test") {
                Button { Task { await test() } } label: {
                    HStack {
                        Text("Test Connection")
                        if isTesting { Spacer(); ProgressView() }
                    }
                }
                .disabled(isTesting)
                if let result {
                    Label(result, systemImage: isHealthy ? "checkmark.circle.fill" : "exclamationmark.triangle.fill")
                        .foregroundStyle(isHealthy ? Color.green : Color.red)
                }
            }
            if bandwidth != nil || cpu != nil {
                Section("Server Activity") {
                    if let cpu { LabeledContent("Processor", value: "\(Int(cpu.utilization.rounded()))%") }
                    if let bandwidth {
                        LabeledContent("Sent to it", value: ByteFormat.string(bandwidth.uploaded))
                        LabeledContent("Received from it", value: ByteFormat.string(bandwidth.downloaded))
                    }
                }
            }
        }
        .navigationTitle("Connection")
        .navigationBarTitleDisplayMode(.inline)
        .task {
            while !Task.isCancelled {
                cpu = try? await workspace.client.cpu()
                bandwidth = try? await workspace.client.bandwidth()
                try? await Task.sleep(for: .seconds(5))
            }
        }
    }

    private func test() async {
        isTesting = true
        defer { isTesting = false }
        let start = ContinuousClock.now
        do {
            _ = try await workspace.client.serverStatus()
            let took = (ContinuousClock.now - start).formatted(.units(allowed: [.seconds, .milliseconds], width: .narrow))
            let signedIn = try await workspace.client.currentAccount() != nil
            isHealthy = signedIn
            result = signedIn ? "Connected and signed in. Answered in \(took)." : "The server answers, but your session has ended."
            if !signedIn { workspace.note(VelocityError.sessionExpired) }
        } catch {
            isHealthy = false
            result = error.localizedDescription
        }
    }
}
