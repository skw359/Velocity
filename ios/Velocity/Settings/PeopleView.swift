import SwiftUI
import VelocityKit

/// The owner's view of everyone with an account.
struct PeopleView: View {
    let workspace: Workspace
    @State private var accounts: [Account]?
    @State private var error: Error?
    @State private var isAdding = false

    var body: some View {
        List(accounts ?? []) { account in
            NavigationLink { PersonView(workspace: workspace, account: account) { Task { await load() } } } label: {
                VStack(alignment: .leading, spacing: 2) {
                    Text(account.username)
                    Text(detail(account)).font(.caption).foregroundStyle(account.status == .suspended ? Color.orange : Color.secondary)
                }
            }
        }
        .overlay { if accounts == nil { if let error { LoadFailure(error: error, retry: load) } else { ProgressView() } } }
        .navigationTitle("People")
        .toolbar { ToolbarItem(placement: .topBarTrailing) { Button { isAdding = true } label: { Label("Add Person", systemImage: "person.badge.plus") } } }
        .task { await load() }
        .refreshable { await load() }
        .sheet(isPresented: $isAdding) { NewPersonView(workspace: workspace) { Task { await load() } } }
    }

    private func detail(_ account: Account) -> String {
        if account.isOwner { return "Owner" }
        if account.status == .suspended { return "Suspended" }
        return account.lastLoginAt.map { "Last signed in \($0.formatted(.relative(presentation: .named)))" } ?? "Never signed in"
    }

    private func load() async {
        do {
            accounts = try await workspace.client.accounts().accounts
            error = nil
        } catch where !error.isCancellation {
            self.error = error
            workspace.note(error)
        } catch {}
    }
}

private struct PersonView: View {
    let workspace: Workspace
    @State var account: Account
    let onChange: () -> Void
    @Environment(\.dismiss) private var dismiss
    @State private var isSettingPassword = false
    @State private var password = ""
    @State private var asksToDelete = false

    var body: some View {
        List {
            Section {
                LabeledContent("Username", value: account.username)
                if let created = account.createdAt { LabeledContent("Added", value: created.formatted(date: .abbreviated, time: .omitted)) }
                if let last = account.lastLoginAt { LabeledContent("Last signed in", value: last.formatted()) }
            }
            if account.isOwner {
                Text("The owner’s access can’t be changed.").foregroundStyle(.secondary)
            } else {
                Section {
                    Picker("Other drives", selection: Binding(get: { account.externalDrives }, set: { access in
                        change { account = try await workspace.client.setDriveAccess(of: account, to: access) }
                    })) { ForEach(Account.DriveAccess.allCases, id: \.self) { Text($0.title).tag($0) } }
                } footer: { Text("Everyone has their own internal storage. This is about drives connected to the server.") }
                Section {
                    Button("Set New Password…") { password = ""; isSettingPassword = true }
                    if account.status == .suspended {
                        Button("Reactivate") { change { account = try await workspace.client.setStatus(of: account, to: .active) } }
                    } else {
                        Button("Suspend", role: .destructive) { change { account = try await workspace.client.setStatus(of: account, to: .suspended) } }
                    }
                }
                Section { Button("Delete Account…", role: .destructive) { asksToDelete = true } }
            }
        }
        .navigationTitle(account.username)
        .navigationBarTitleDisplayMode(.inline)
        .alert("New Password", isPresented: $isSettingPassword) {
            SecureField("At least 8 characters", text: $password).textContentType(.newPassword)
            Button("Cancel", role: .cancel) { password = "" }
            Button("Set") {
                let new = password
                password = ""
                change {
                    try await workspace.client.resetPassword(of: account, to: new)
                    workspace.show("Password set. They’re signed out everywhere.")
                }
            }
        }
        .confirmationDialog("Delete \(account.username)?", isPresented: $asksToDelete, titleVisibility: .visible) {
            Button("Delete Account, Keep Files", role: .destructive) { remove(deleteFiles: false) }
            Button("Delete Account and All Their Files", role: .destructive) { remove(deleteFiles: true) }
        } message: { Text("Deleting their files removes them from your server for good, without going through the Trash.") }
    }

    private func change(_ body: @escaping () async throws -> Void) {
        Task {
            do {
                try await body()
                onChange()
            } catch { workspace.report(error) }
        }
    }

    private func remove(deleteFiles: Bool) {
        change {
            try await workspace.client.deleteAccount(account, deleteFiles: deleteFiles)
            dismiss()
        }
    }
}

private struct NewPersonView: View {
    let workspace: Workspace
    let onAdd: () -> Void
    @Environment(\.dismiss) private var dismiss
    @State private var username = ""
    @State private var password = ""
    @State private var access = Account.DriveAccess.none
    @State private var problem: String?
    @State private var isWorking = false

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    TextField("Username", text: $username).textInputAutocapitalization(.never).autocorrectionDisabled()
                    SecureField("Password", text: $password).textContentType(.newPassword)
                } footer: {
                    if let problem { Text(problem).foregroundStyle(.red) } else { Text("At least 8 characters. They can change it after signing in.") }
                }
                Picker("Other drives", selection: $access) { ForEach(Account.DriveAccess.allCases, id: \.self) { Text($0.title).tag($0) } }
            }
            .navigationTitle("Add Person")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } }
                ToolbarItem(placement: .confirmationAction) { Button("Add") { add() }.disabled(isWorking || username.isEmpty || password.count < 8) }
            }
        }
    }

    private func add() {
        isWorking = true
        Task {
            defer { isWorking = false }
            do {
                _ = try await workspace.client.createAccount(username: username, password: password, access: access)
                onAdd()
                dismiss()
            } catch {
                workspace.note(error)
                problem = error.localizedDescription
            }
        }
    }
}
