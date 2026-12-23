import LocalAuthentication
import SwiftUI

/// Asks for Face ID, Touch ID or the passcode before showing anything. It guards what is on this
/// phone; the server's own sign-in is separate and unaffected.
@MainActor @Observable
final class AppLock {
    private(set) var isLocked: Bool
    private(set) var isEnabled: Bool
    private(set) var message: String?
    private var isAsking = false
    private var hasAsked = false

    init() {
        let enabled = AppGroup.defaults.bool(forKey: Preference.appLock)
        isEnabled = enabled
        isLocked = enabled
    }

    static var methodName: String {
        let context = LAContext()
        _ = context.canEvaluatePolicy(.deviceOwnerAuthentication, error: nil)
        switch context.biometryType {
        case .faceID: return "Face ID"
        case .touchID: return "Touch ID"
        case .opticID: return "Optic ID"
        default: return "Passcode"
        }
    }

    func lock() {
        guard isEnabled else { return }
        isLocked = true
        hasAsked = false
    }

    /// Once a lock: the Face ID prompt itself makes the app inactive and active again, so asking
    /// on every activation would never let anyone cancel.
    func askOnce() async {
        guard !hasAsked else { return }
        hasAsked = true
        await unlock()
    }

    func unlock() async {
        guard isLocked, !isAsking else { return }
        if await authenticate("Unlock Velocity") { isLocked = false }
    }

    /// Asked both ways: turning the lock off also needs proof it's you.
    func setEnabled(_ enabled: Bool) async {
        guard await authenticate(enabled ? "Turn on the lock" : "Turn off the lock") else { return }
        store(enabled)
    }

    private func store(_ enabled: Bool) {
        isEnabled = enabled
        AppGroup.defaults.set(enabled, forKey: Preference.appLock)
    }

    private func authenticate(_ reason: String) async -> Bool {
        isAsking = true
        defer { isAsking = false }
        message = nil
        let context = LAContext()
        var problem: NSError?
        guard context.canEvaluatePolicy(.deviceOwnerAuthentication, error: &problem) else {
            message = "Set a passcode on this iPhone to use the lock."
            // Without a passcode there is nothing to ask for, and no way back in otherwise.
            if problem?.code == LAError.passcodeNotSet.rawValue, isLocked {
                store(false)
                return true
            }
            return false
        }
        do {
            return try await context.evaluatePolicy(.deviceOwnerAuthentication, localizedReason: reason)
        } catch {
            return false
        }
    }
}

struct LockScreen: View {
    let lock: AppLock

    var body: some View {
        VStack(spacing: 20) {
            Image(systemName: "lock.fill")
                .font(.system(size: 44))
                .foregroundStyle(.secondary)
                .accessibilityHidden(true)
            Text("Velocity is locked").font(.title3.weight(.semibold))
            if let message = lock.message {
                Text(message).font(.callout).foregroundStyle(.secondary).multilineTextAlignment(.center)
            }
            Button("Unlock") { Task { await lock.unlock() } }
                .buttonStyle(.borderedProminent)
        }
        .padding()
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(Color(.systemBackground))
    }
}
