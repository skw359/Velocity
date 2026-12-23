import PhotosUI
import SwiftUI
import UIKit
import VelocityKit

struct AccountView: View {
    let workspace: Workspace
    @State private var photo: PhotosPickerItem?
    @State private var isWorking = false

    var body: some View {
        List {
            Section {
                VStack(spacing: 12) {
                    AvatarView(version: workspace.account?.avatarAt, size: 96)
                    Text(workspace.session.username).font(.title2.bold())
                    if isWorking { ProgressView() }
                }
                .frame(maxWidth: .infinity)
                .listRowBackground(Color.clear)
                PhotosPicker("Choose Picture", selection: $photo, matching: .images)
                if workspace.account?.avatarAt != nil {
                    Button("Remove Picture", role: .destructive) { change { try await workspace.client.removeAvatar() } }
                }
            }
            .disabled(isWorking)
            Section {
                NavigationLink("Change Password") { ChangePasswordView(workspace: workspace) }
                NavigationLink("App Passwords") { AppPasswordsView(workspace: workspace) }
            }
            if let account = workspace.account {
                Section("Access") {
                    LabeledContent("Role", value: account.isOwner ? "Owner" : "Member")
                    LabeledContent("Internal storage", value: "Read and write")
                    LabeledContent("Other drives", value: account.externalDrives.title)
                }
            }
        }
        .navigationTitle("Account")
        .navigationBarTitleDisplayMode(.inline)
        .onChange(of: photo) { _, chosen in
            guard let chosen else { return }
            photo = nil
            change {
                guard let data = try await chosen.loadTransferable(type: Data.self), let image = Self.avatar(from: data) else {
                    throw VelocityError.operationFailed(message: "That picture couldn’t be read.")
                }
                return try await workspace.client.setAvatar(image, contentType: "image/jpeg")
            }
        }
    }

    /// Shrunk here: the server caps the size, and a phone photo is far beyond what's shown.
    private static func avatar(from data: Data) -> Data? {
        guard let image = UIImage(data: data), image.size.width > 0, image.size.height > 0 else { return nil }
        let side: CGFloat = 512
        let scale = side / min(image.size.width, image.size.height)
        let size = CGSize(width: image.size.width * scale, height: image.size.height * scale)
        let format = UIGraphicsImageRendererFormat()
        format.scale = 1
        return UIGraphicsImageRenderer(size: CGSize(width: side, height: side), format: format).jpegData(withCompressionQuality: 0.85) { _ in
            image.draw(in: CGRect(x: (side - size.width) / 2, y: (side - size.height) / 2, width: size.width, height: size.height))
        }
    }

    private func change(_ body: @escaping () async throws -> Account) {
        isWorking = true
        Task {
            defer { isWorking = false }
            do { workspace.setAccount(try await body()) } catch { workspace.report(error) }
        }
    }
}

extension Account.DriveAccess {
    var title: String {
        switch self {
        case .none: return "No access"
        case .ro: return "Read-only"
        case .rw: return "Read and write"
        }
    }
}

private struct ChangePasswordView: View {
    let workspace: Workspace
    @Environment(\.dismiss) private var dismiss
    @State private var current = ""
    @State private var new = ""
    @State private var repeated = ""
    @State private var problem: String?
    @State private var isWorking = false

    var body: some View {
        Form {
            Section {
                SecureField("Current password", text: $current).textContentType(.password)
                SecureField("New password", text: $new).textContentType(.newPassword)
                SecureField("Repeat new password", text: $repeated).textContentType(.newPassword)
            } footer: {
                if let problem { Text(problem).foregroundStyle(.red) } else { Text("At least 8 characters. Your other devices are signed out and your app passwords are revoked.") }
            }
            Button("Change Password") { change() }.disabled(isWorking || current.isEmpty || new.isEmpty)
        }
        .navigationTitle("Change Password")
        .navigationBarTitleDisplayMode(.inline)
    }

    private func change() {
        guard new.count >= 8 else { problem = "Use at least 8 characters."; return }
        guard new == repeated else { problem = "The new passwords don’t match."; return }
        isWorking = true
        problem = nil
        Task {
            defer { isWorking = false }
            do {
                try await workspace.client.changePassword(current: current, new: new)
                current = ""; new = ""; repeated = ""
                workspace.show("Password changed")
                dismiss()
            } catch {
                workspace.note(error)
                problem = error.localizedDescription
            }
        }
    }
}

private struct AppPasswordsView: View {
    let workspace: Workspace
    @State private var passwords: [AppPassword]?
    @State private var error: Error?
    @State private var isAdding = false
    @State private var name = ""
    @State private var accountPassword = ""
    @State private var created: NewAppPassword?

    var body: some View {
        List {
            if let created {
                Section {
                    Text(created.secret).font(.body.monospaced()).textSelection(.enabled)
                    Button { copy(created.secret) } label: { Label("Copy", systemImage: "doc.on.doc") }
                } header: { Text("New password for \(created.password.name)") } footer: { Text("It’s shown only this once. Copy it now.") }
            }
            Section {
                ForEach(passwords ?? []) { password in
                    VStack(alignment: .leading, spacing: 2) {
                        Text(password.name)
                        Text(password.lastUsedAt.map { "Last used \($0.formatted(.relative(presentation: .named)))" } ?? "Never used")
                            .font(.caption).foregroundStyle(.secondary)
                    }
                    .swipeActions { Button("Revoke", role: .destructive) { revoke(password) } }
                }
                Button { name = ""; accountPassword = ""; isAdding = true } label: { Label("New App Password", systemImage: "plus") }
            } footer: {
                if let error { Text(error.localizedDescription).foregroundStyle(.red) } else {
                    Text("For connecting your files to Finder, Windows Explorer and other WebDAV apps without giving them your real password. Swipe to revoke one.")
                }
            }
        }
        .navigationTitle("App Passwords")
        .navigationBarTitleDisplayMode(.inline)
        .task { await load() }
        .alert("New App Password", isPresented: $isAdding) {
            TextField("What it’s for", text: $name)
            SecureField("Your account password", text: $accountPassword)
            Button("Cancel", role: .cancel) { accountPassword = "" }
            Button("Create") { create() }
        }
    }

    /// Off this phone's clipboard after a minute, and never on another device's.
    private func copy(_ secret: String) {
        UIPasteboard.general.setItems([["public.utf8-plain-text": secret]],
                                      options: [.localOnly: true, .expirationDate: Date().addingTimeInterval(60)])
        workspace.show("Copied for one minute")
    }

    private func load() async {
        do {
            passwords = try await workspace.client.appPasswords()
            error = nil
        } catch where !error.isCancellation {
            self.error = error
            workspace.note(error)
        } catch {}
    }

    private func create() {
        let name = name, password = accountPassword
        accountPassword = ""
        Task {
            do {
                created = try await workspace.client.createAppPassword(name: name, accountPassword: password)
                await load()
            } catch { workspace.report(error) }
        }
    }

    private func revoke(_ password: AppPassword) {
        Task {
            do { try await workspace.client.revokeAppPassword(password.id) } catch { workspace.report(error) }
            await load()
        }
    }
}
