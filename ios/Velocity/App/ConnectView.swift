import SwiftUI
import VelocityKit

/// Finding the server, then signing in to it (or creating the first account on a new one).
struct ConnectView: View {
    let app: AppModel

    @AppStorage(Preference.allowInsecureLocal, store: AppGroup.defaults) private var allowInsecure = false
    @State private var address = AppGroup.defaults.string(forKey: Preference.lastServer) ?? ""
    @State private var found: Found?
    @State private var isConnecting = false
    @State private var problem: String?
    @State private var attempts: [Attempt] = []
    @FocusState private var isEditing: Bool

    struct Found: Hashable {
        let server: ServerAddress
        let status: ServerStatus
    }

    struct Attempt: Identifiable {
        let id = UUID()
        let origin: String
        let result: String
    }

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    VStack(spacing: 10) {
                        Image("Logo").resizable().scaledToFit().frame(height: 64).accessibilityHidden(true)
                        Text("Velocity").font(.largeTitle.bold())
                        Text("Connect to your own server.").foregroundStyle(.secondary)
                    }
                    .frame(maxWidth: .infinity)
                    .listRowBackground(Color.clear)
                }
                Section {
                    TextField("Server address", text: $address, prompt: Text("files.example.com"))
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .keyboardType(.URL)
                        .textContentType(.URL)
                        .submitLabel(.go)
                        .focused($isEditing)
                        .onSubmit { connect() }
                    Button(action: connect) {
                        HStack {
                            Text(isConnecting ? "Connecting…" : "Connect")
                            if isConnecting { Spacer(); ProgressView() }
                        }
                    }
                    .disabled(isConnecting || address.trimmingCharacters(in: .whitespaces).isEmpty)
                } footer: {
                    if let problem = problem ?? app.startupProblem {
                        Label(problem, systemImage: "exclamationmark.triangle.fill").foregroundStyle(.red)
                    }
                }
                if !attempts.isEmpty {
                    Section("What Was Tried") {
                        ForEach(attempts) { attempt in
                            VStack(alignment: .leading, spacing: 2) {
                                Text(attempt.origin).font(.callout.monospaced())
                                Text(attempt.result).font(.caption).foregroundStyle(.secondary)
                            }
                        }
                    }
                }
                Section {
                    Toggle("Allow unencrypted local connection", isOn: $allowInsecure)
                } footer: {
                    Text("Only for a server on your own network that has no HTTPS. Your password and files then travel unencrypted, so anyone on that network could read them. Addresses on the internet always need HTTPS.")
                }
            }
            .navigationDestination(item: $found) { SignInForm(app: app, server: $0.server, status: $0.status) }
        }
    }

    private func connect() {
        guard !isConnecting else { return }
        isEditing = false
        problem = nil
        attempts = []
        let candidates: [ServerAddress]
        do {
            candidates = try ServerAddress.candidates(for: address, allowInsecureLocal: allowInsecure)
        } catch {
            problem = (error as? ServerAddressError)?.message ?? error.localizedDescription
            return
        }
        isConnecting = true
        Task {
            defer { isConnecting = false }
            for server in candidates {
                do {
                    let status = try await VelocityClient(server: server, transport: app.transport).serverStatus()
                    found = Found(server: server, status: status)
                    attempts = []
                    return
                } catch {
                    attempts.append(Attempt(origin: server.origin, result: error.localizedDescription))
                }
            }
            problem = candidates.count == 1 ? attempts[0].result : "Couldn’t connect to a Velocity server there."
            if candidates.count == 1 { attempts = [] }
        }
    }
}

struct SignInForm: View {
    let app: AppModel
    let server: ServerAddress
    let status: ServerStatus

    @State private var username = AppGroup.defaults.string(forKey: Preference.lastUsername) ?? ""
    @State private var password = ""
    @State private var confirmation = ""
    @State private var isCreating = false
    @State private var isWorking = false
    @State private var problem: String?

    private var creates: Bool { isCreating || !status.hasUsers }

    var body: some View {
        Form {
            Section {
                LabeledContent("Server", value: server.displayName)
                Label(server.isSecure ? "Encrypted connection" : "Not encrypted: only use this on a network you trust",
                      systemImage: server.isSecure ? "lock.fill" : "lock.open.fill")
                    .foregroundStyle(server.isSecure ? Color.secondary : Color.orange)
                    .font(.callout)
            }
            Section {
                TextField("Username", text: $username)
                    .textContentType(.username)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                SecureField("Password", text: $password)
                    .textContentType(creates ? .newPassword : .password)
                    .onSubmit { if !creates { submit() } }
                if creates { SecureField("Repeat password", text: $confirmation).textContentType(.newPassword) }
                Button(action: submit) {
                    HStack {
                        Text(creates ? "Create Account" : "Sign In")
                        if isWorking { Spacer(); ProgressView() }
                    }
                }
                .disabled(isWorking || username.isEmpty || password.isEmpty)
            } header: {
                if !status.hasUsers { Text("This server is new. The first account owns it.") }
            } footer: {
                if let problem { Label(problem, systemImage: "exclamationmark.triangle.fill").foregroundStyle(.red) }
            }
            if status.hasUsers, status.canSignUp {
                Button(isCreating ? "I Already Have an Account" : "Create an Account") { isCreating.toggle() }
            }
        }
        .navigationTitle(creates ? "Create Account" : "Sign In")
        .navigationBarTitleDisplayMode(.inline)
    }

    private func submit() {
        problem = nil
        if creates {
            guard password.count >= 8 else { problem = "Use at least 8 characters."; return }
            guard password == confirmation else { problem = "The passwords don’t match."; return }
        }
        isWorking = true
        Task {
            defer { isWorking = false }
            do {
                let client = VelocityClient(server: server, transport: app.transport)
                let (session, account) = creates
                    ? try await client.signUp(username: username, password: password)
                    : try await client.signIn(username: username, password: password)
                password = ""
                confirmation = ""
                try app.signedIn(session, account)
            } catch { problem = error.localizedDescription }
        }
    }
}

/// Shown over the app when the session has ended, so nothing underneath is lost.
struct SignInAgainView: View {
    let workspace: Workspace
    @State private var password = ""
    @State private var isWorking = false
    @State private var problem: String?
    @State private var isLeaving = false

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    LabeledContent("Server", value: workspace.session.server.displayName)
                    LabeledContent("Username", value: workspace.session.username)
                    SecureField("Password", text: $password).textContentType(.password).onSubmit(submit)
                    Button(action: submit) {
                        HStack {
                            Text("Sign In")
                            if isWorking { Spacer(); ProgressView() }
                        }
                    }
                    .disabled(isWorking || password.isEmpty)
                } footer: {
                    if let problem {
                        Label(problem, systemImage: "exclamationmark.triangle.fill").foregroundStyle(.red)
                    } else {
                        Text("Your session has ended. Transfers continue once you’re signed in.")
                    }
                }
                Button("Sign Out of This Server", role: .destructive) { isLeaving = true }
            }
            .navigationTitle("Sign In Again")
            .navigationBarTitleDisplayMode(.inline)
            .signOutDialog(isPresented: $isLeaving, workspace: workspace)
        }
        .interactiveDismissDisabled()
    }

    private func submit() {
        guard !isWorking, !password.isEmpty else { return }
        isWorking = true
        problem = nil
        Task {
            defer { isWorking = false }
            do {
                let client = VelocityClient(server: workspace.session.server, transport: workspace.app.transport)
                let (session, account) = try await client.signIn(username: workspace.session.username, password: password)
                password = ""
                try workspace.app.signedIn(session, account)
            } catch { problem = error.localizedDescription }
        }
    }
}

extension View {
    func signOutDialog(isPresented: Binding<Bool>, workspace: Workspace) -> some View {
        let hasCopies = !workspace.offline.all().isEmpty
        let unfinished = workspace.uploads.unfinished.count
        return confirmationDialog("Sign out?", isPresented: isPresented, titleVisibility: .visible) {
            Button(hasCopies ? "Sign Out and Remove Offline Files" : "Sign Out", role: .destructive) {
                Task { await workspace.app.signOut(keepOfflineFiles: false) }
            }
            if hasCopies {
                Button("Sign Out, Keep Offline Files") { Task { await workspace.app.signOut(keepOfflineFiles: true) } }
            }
        } message: {
            Text((unfinished > 0 ? "\(unfinished) unfinished \(unfinished == 1 ? "upload" : "uploads") will be cancelled. " : "")
                + (hasCopies ? "Files you keep can be opened again after signing in to the same account. " : "")
                + "Nothing on your server is deleted.")
        }
    }
}
