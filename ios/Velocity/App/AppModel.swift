import SwiftUI
import UIKit
import VelocityKit

@MainActor @Observable
final class AppModel {
    enum Phase {
        case signedOut
        case signedIn(Workspace)
    }

    private(set) var phase = Phase.signedOut
    /// Why the app is back at the sign-in screen, when that wasn't the user's doing.
    private(set) var startupProblem: String?
    let lock = AppLock()
    let transport = URLSessionTransport()
    @ObservationIgnored private let store: SessionStore = KeychainSessionStore()
    @ObservationIgnored private var backgroundTask = UIBackgroundTaskIdentifier.invalid

    var workspace: Workspace? {
        if case .signedIn(let workspace) = phase { return workspace }
        return nil
    }

    func launch() {
        Preference.registerDefaults()
        // The Keychain outlives a deleted app; a fresh install shouldn't start signed in.
        if !UserDefaults.standard.bool(forKey: Preference.hasLaunched) {
            try? store.clear()
            UserDefaults.standard.set(true, forKey: Preference.hasLaunched)
        }
        do {
            if let session = try store.load() { open(session, account: nil) }
        } catch {
            startupProblem = error.localizedDescription
        }
    }

    func signedIn(_ session: Session, _ account: Account) throws {
        try store.save(session)
        startupProblem = nil
        AppGroup.defaults.set(session.server.origin, forKey: Preference.lastServer)
        AppGroup.defaults.set(session.username, forKey: Preference.lastUsername)
        if let workspace, workspace.session.storageKey == session.storageKey {
            workspace.renew(session, account)
        } else {
            open(session, account: account)
        }
    }

    private func open(_ session: Session, account: Account?) {
        phase = .signedIn(Workspace(session: session, account: account, transport: transport, app: self))
    }

    /// Ends the session here even if the server can't be told; it forgets idle ones by itself.
    func signOut(keepOfflineFiles: Bool) async {
        guard let workspace else { return }
        await workspace.close(keepOfflineFiles: keepOfflineFiles)
        try? await workspace.client.signOut()
        try? store.clear()
        phase = .signedOut
    }

    // MARK: Lifecycle

    func didBecomeActive() {
        endBackgroundTask()
        Task { await lock.askOnce() }
        workspace?.didBecomeActive()
    }

    func didEnterBackground() {
        lock.lock()
        guard let workspace else { return }
        backgroundTask = UIApplication.shared.beginBackgroundTask(withName: "Hand over uploads") { [weak self] in
            MainActor.assumeIsolated { self?.endBackgroundTask() }
        }
        Task {
            await workspace.didEnterBackground()
            endBackgroundTask()
        }
    }

    private func endBackgroundTask() {
        guard backgroundTask != .invalid else { return }
        UIApplication.shared.endBackgroundTask(backgroundTask)
        backgroundTask = .invalid
    }

    func finishBackgroundEvents(for identifier: String, completion: @escaping () -> Void) {
        guard let workspace else { completion(); return }
        workspace.finishBackgroundEvents(for: identifier, completion: completion)
    }
}
