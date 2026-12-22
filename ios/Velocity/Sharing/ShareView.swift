import SwiftUI
import UIKit
import VelocityKit

/// Makes and changes the link to one or more items, or a link through which others send files in.
struct ShareView: View {
    let items: [RemoteItem]
    var isRequest = false
    /// Set when opened from the list of links.
    var existing: Share?

    @Environment(Workspace.self) private var workspace
    @Environment(\.dismiss) private var dismiss
    @State private var share: Share?
    @State private var hasChecked = false
    @State private var error: Error?
    @State private var isWorking = false
    @State private var asksToRevoke = false
    @State private var newPassword = ""
    @State private var isSettingPassword = false
    @State private var message = ""
    @State private var isSending = false

    private var isForUpload: Bool { share?.isRequest ?? isRequest }
    private var name: String { share?.name ?? (items.count == 1 ? items[0].name : "\(items.count) items") }

    var body: some View {
        NavigationStack {
            Form {
                if let share {
                    linkSection(share)
                    accessSection(share)
                    optionsSection(share)
                    if share.isRequest { requestSection(share) }
                    Section { Button(share.isRequest ? "Delete Request" : "Delete Link", role: .destructive) { asksToRevoke = true } }
                } else if let error, !hasChecked {
                    LoadFailure(error: error, retry: load)
                } else if !hasChecked {
                    ProgressView().frame(maxWidth: .infinity)
                } else {
                    Section {
                        Label(name, systemImage: isForUpload ? "tray.and.arrow.down" : "link").font(.headline)
                        Button(isForUpload ? "Create File Request" : "Create Link") { change { try await create() } }.disabled(isWorking)
                    } footer: {
                        Text(isForUpload
                            ? "Anyone with the link can send files into this folder. They can’t see what’s in it, and nothing already there is replaced."
                            : "The link starts out private: only you can open it, signed in, until you let others in.")
                    }
                }
            }
            .disabled(isWorking)
            .navigationTitle(isForUpload ? "File Request" : "Share Link")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } } }
            .task { if !hasChecked { await load() } }
            .alert("Link Password", isPresented: $isSettingPassword) {
                SecureField("At least 6 characters", text: $newPassword)
                Button("Cancel", role: .cancel) { newPassword = "" }
                Button("Set") {
                    let password = newPassword
                    newPassword = ""
                    apply(ShareChanges(password: .set(password)))
                }
            }
            .confirmationDialog(isForUpload ? "Delete this request?" : "Delete this link?", isPresented: $asksToRevoke, titleVisibility: .visible) {
                Button("Delete", role: .destructive) { revoke() }
            } message: {
                Text(isForUpload ? "The link stops working. Files already received stay." : "The link stops working. The files themselves stay.")
            }
            .sheet(isPresented: $isSending) {
                if let share { ActivitySheet(items: [share.link(on: workspace.session.server)]).ignoresSafeArea().presentationDetents([.medium, .large]) }
            }
        }
    }

    private func linkSection(_ share: Share) -> some View {
        Section {
            Label(share.name, systemImage: share.symbol).font(.headline)
            Text(share.link(on: workspace.session.server).absoluteString).font(.footnote.monospaced()).textSelection(.enabled).lineLimit(3)
            Button {
                UIPasteboard.general.url = share.link(on: workspace.session.server)
                workspace.show("Link copied")
            } label: { Label("Copy Link", systemImage: "doc.on.doc") }
            Button { isSending = true } label: { Label("Send Link…", systemImage: "square.and.arrow.up") }
        } footer: { ShareStatus(share: share) }
    }

    private func accessSection(_ share: Share) -> some View {
        Section {
            Toggle(share.isRequest ? "Accepting files" : "Anyone with the link", isOn: Binding(
                get: { share.access == .public },
                set: { apply(ShareChanges(access: $0 ? .public : .restricted)) }))
        } footer: {
            if share.isRequest {
                Text(share.access == .public ? "Anyone with the link can send files." : "Paused. The link says it isn’t accepting files.")
            } else {
                Text(share.access == .public ? "Public: no Velocity account is needed." : "Private: only you can open it, signed in to Velocity.")
            }
        }
    }

    private func optionsSection(_ share: Share) -> some View {
        Section("Limits") {
            Toggle("Expires", isOn: Binding(
                get: { share.expiresAt != nil },
                set: { apply(ShareChanges(expiresAt: $0 ? .set(Date().addingTimeInterval(7 * 24 * 60 * 60)) : .remove)) }))
            if let expires = share.expiresAt {
                DatePicker("On", selection: Binding(get: { expires }, set: { apply(ShareChanges(expiresAt: .set($0))) }),
                           in: Date()..., displayedComponents: [.date, .hourAndMinute])
            }
            if share.hasPassword == true {
                Button("Change Password…") { isSettingPassword = true }
                Button("Remove Password", role: .destructive) { apply(ShareChanges(password: .remove)) }
            } else {
                Button("Add Password…") { isSettingPassword = true }
            }
        }
    }

    private func requestSection(_ share: Share) -> some View {
        Section {
            TextField("What should people send?", text: $message, axis: .vertical).lineLimit(2...5)
            if message != share.message ?? "" {
                Button("Save Message") { apply(ShareChanges(message: message.isEmpty ? .remove : .set(String(message.prefix(500))))) }
            }
            if let received = share.received {
                LabeledContent("Received", value: received.files == 0 ? "Nothing yet" : "\(received.files) files, \(ByteFormat.string(received.bytes))")
                if let last = received.lastAt { LabeledContent("Last one", value: last.formatted(.relative(presentation: .named))) }
            }
        } header: { Text("Message") } footer: { Text("Shown to people who open the link.") }
    }

    private func load() async {
        do {
            if let existing { share = existing } else if items.count == 1 {
                share = try await workspace.client.existingShare(for: items[0], request: isRequest)
            }
            message = share?.message ?? ""
            hasChecked = true
            error = nil
        } catch where !error.isCancellation {
            self.error = error
            workspace.note(error)
        } catch {}
    }

    private func create() async throws {
        share = items.count == 1 ? try await workspace.client.createShare(for: items[0], request: isRequest)
            : try await workspace.client.createShare(for: items)
        message = share?.message ?? ""
    }

    private func apply(_ changes: ShareChanges) {
        guard let share else { return }
        change { self.share = try await workspace.client.update(share, changes) }
    }

    private func revoke() {
        guard let share else { return }
        change {
            try await workspace.client.revoke(share)
            workspace.changed([])
            dismiss()
        }
    }

    private func change(_ body: @escaping () async throws -> Void) {
        isWorking = true
        Task {
            defer { isWorking = false }
            do { try await body() } catch { workspace.report(error) }
        }
    }
}

/// Whether others can use the link right now, in words and colour.
struct ShareStatus: View {
    let share: Share

    var body: some View {
        Label(text, systemImage: symbol).foregroundStyle(color)
    }

    private var text: String {
        if share.available == false { return share.unavailableReason ?? "What it points to is no longer there" }
        if share.isExpired { return "Expired" }
        if share.isRequest { return share.access == .public ? "Accepting files" : "Paused" }
        return (share.access == .public ? "Public" : "Private") + (share.hasPassword == true ? ", with password" : "")
    }

    private var symbol: String {
        if share.available == false || share.isExpired { return "xmark.circle" }
        return share.isOpenToOthers ? (share.isRequest ? "tray.and.arrow.down" : "globe") : (share.isRequest ? "pause.circle" : "lock")
    }

    private var color: Color {
        if share.available == false || share.isExpired { return .secondary }
        return share.isOpenToOthers ? .orange : .green
    }
}

extension Share {
    var symbol: String {
        switch type {
        case .folder: return "folder"
        case .request: return "tray.and.arrow.down"
        case .selection: return "square.stack"
        case .file: return FileKind.of(name).symbol
        }
    }
}

struct SharedLinksView: View {
    @Environment(Workspace.self) private var workspace
    @State private var shares: [Share]?
    @State private var error: Error?
    @State private var opened: Share?

    var body: some View {
        List {
            section("Links", (shares ?? []).filter { !$0.isRequest })
            section("File Requests", (shares ?? []).filter(\.isRequest))
        }
        .overlay {
            if shares == nil {
                if let error { LoadFailure(error: error, retry: load) } else { ProgressView() }
            } else if shares?.isEmpty == true {
                ContentUnavailableView("Nothing Shared", systemImage: "link", description: Text("Links you create to files and folders are listed here."))
            }
        }
        .navigationTitle("Shared Links")
        .task { await load() }
        .refreshable { await load() }
        .sheet(item: $opened, onDismiss: { Task { await load() } }) { ShareView(items: [], existing: $0) }
    }

    @ViewBuilder private func section(_ title: String, _ shares: [Share]) -> some View {
        if !shares.isEmpty {
            Section(title) {
                ForEach(shares) { share in
                    Button { opened = share } label: {
                        HStack(spacing: 12) {
                            Image(systemName: share.symbol).foregroundStyle(.tint).frame(width: 28).accessibilityHidden(true)
                            VStack(alignment: .leading, spacing: 3) {
                                Text(share.name).foregroundStyle(.primary).lineLimit(1).truncationMode(.middle)
                                ShareStatus(share: share).font(.caption)
                                if let expires = share.expiresAt, !share.isExpired {
                                    Text("Expires \(expires.formatted(.relative(presentation: .named)))").font(.caption).foregroundStyle(.secondary)
                                }
                                if let received = share.received, received.files > 0 {
                                    Text("\(received.files) files received").font(.caption).foregroundStyle(.secondary)
                                }
                            }
                        }
                    }
                    .swipeActions { Button("Delete", role: .destructive) { revoke(share) } }
                    .contextMenu {
                        Button { UIPasteboard.general.url = share.link(on: workspace.session.server); workspace.show("Link copied") } label: {
                            Label("Copy Link", systemImage: "doc.on.doc")
                        }
                    }
                }
            }
        }
    }

    private func load() async {
        do {
            shares = try await workspace.client.shares()
            error = nil
        } catch where !error.isCancellation {
            self.error = error
            workspace.note(error)
        } catch {}
    }

    private func revoke(_ share: Share) {
        Task {
            do {
                try await workspace.client.revoke(share)
                shares?.removeAll { $0.id == share.id }
            } catch {
                workspace.report(error)
                await load()
            }
        }
    }
}
