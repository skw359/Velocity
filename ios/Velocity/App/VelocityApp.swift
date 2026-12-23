import SwiftUI
import UIKit
import VelocityKit

@main
struct VelocityApp: App {
    @UIApplicationDelegateAdaptor(AppDelegate.self) private var delegate
    @Environment(\.scenePhase) private var phase
    @AppStorage(Preference.appearance) private var appearance = Appearance.system

    @State private var shield = Shield()

    private var app: AppModel { delegate.app }

    var body: some Scene {
        WindowGroup {
            RootView(app: app)
                .preferredColorScheme(appearance.colorScheme)
                // The window below covers sheets too, but can't exist until the first scene does.
                .overlay { if app.lock.isLocked { LockScreen(lock: app.lock) } }
                .onChange(of: app.lock.isLocked) { shield.update(app.lock, isActive: phase == .active) }
        }
        .onChange(of: phase, initial: true) { _, phase in
            switch phase {
            case .active: app.didBecomeActive()
            case .background: app.didEnterBackground()
            default: break
            }
            shield.update(app.lock, isActive: phase == .active)
        }
    }
}

/// A window above everything, sheets and previews included, while the app is locked or, with the
/// lock turned on, shown in the app switcher.
@MainActor
final class Shield {
    private var window: UIWindow?

    func update(_ lock: AppLock, isActive: Bool) {
        guard lock.isLocked || (lock.isEnabled && !isActive) else {
            window?.isHidden = true
            window = nil
            return
        }
        guard window == nil, let scene = UIApplication.shared.connectedScenes.compactMap({ $0 as? UIWindowScene }).first else { return }
        let window = UIWindow(windowScene: scene)
        window.windowLevel = .alert + 1
        window.rootViewController = UIHostingController(rootView: ShieldView(lock: lock))
        window.isHidden = false
        self.window = window
    }
}

private struct ShieldView: View {
    let lock: AppLock

    var body: some View {
        if lock.isLocked { LockScreen(lock: lock) } else { Color(.systemBackground).ignoresSafeArea() }
    }
}

enum Appearance: String, CaseIterable {
    case system, light, dark

    var title: String { rawValue.capitalized }
    var colorScheme: ColorScheme? {
        switch self {
        case .system: return nil
        case .light: return .light
        case .dark: return .dark
        }
    }
}

final class AppDelegate: NSObject, UIApplicationDelegate {
    @MainActor lazy var app = AppModel()

    func application(_ application: UIApplication, didFinishLaunchingWithOptions options: [UIApplication.LaunchOptionsKey: Any]? = nil) -> Bool {
        app.launch()
        return true
    }

    /// iOS relaunches the app here when background transfers finish without it.
    func application(_ application: UIApplication, handleEventsForBackgroundURLSession identifier: String,
                     completionHandler: @escaping () -> Void) {
        app.finishBackgroundEvents(for: identifier, completion: completionHandler)
    }
}

struct RootView: View {
    let app: AppModel

    var body: some View {
        switch app.phase {
        case .signedOut:
            ConnectView(app: app)
        case .signedIn(let workspace):
            MainView(workspace: workspace)
                .environment(workspace)
                .id(ObjectIdentifier(workspace))
        }
    }
}
