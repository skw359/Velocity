import SwiftUI
import VelocityKit

enum MainTab: Hashable { case home, browse, search, activity, settings }

/// Lets any screen send the user to a folder in Browse.
@MainActor @Observable
final class Navigator {
    var tab = MainTab.home
    var browsePath: [BrowsePlace] = []

    func show(_ folder: FolderRef) {
        browsePath = folder.trail.map { .folder($0) }
        tab = .browse
    }
}

enum BrowsePlace: Hashable {
    case folder(FolderRef)
    case trash, shares, offline
}

struct MainView: View {
    @Bindable var workspace: Workspace
    @State private var navigator = Navigator()
    @State private var isSigningIn = false

    private var transfers: Int {
        workspace.uploads.records.filter { $0.state == .uploading || $0.state == .waiting }.count
            + workspace.downloads.records.filter { $0.state == .downloading || $0.state == .waiting }.count
    }

    var body: some View {
        TabView(selection: $navigator.tab) {
            HomeView(workspace: workspace).tabItem { Label("Home", systemImage: "house") }.tag(MainTab.home)
            BrowseView(workspace: workspace).tabItem { Label("Browse", systemImage: "folder") }.tag(MainTab.browse)
            SearchView(workspace: workspace).tabItem { Label("Search", systemImage: "magnifyingglass") }.tag(MainTab.search)
            ActivityView().tabItem { Label("Activity", systemImage: "arrow.up.arrow.down") }.tag(MainTab.activity).badge(transfers)
            SettingsView().tabItem { Label("Settings", systemImage: "gearshape") }.tag(MainTab.settings)
        }
        .environment(navigator)
        .safeAreaInset(edge: .top, spacing: 0) {
            if !workspace.isOnline {
                Label("Offline. Only files kept on this iPhone can be opened.", systemImage: "wifi.slash")
                    .font(.footnote)
                    .frame(maxWidth: .infinity)
                    .padding(.vertical, 6)
                    .background(.bar)
            }
        }
        .overlay(alignment: .bottom) { NoticeBanner(workspace: workspace) }
        .sheet(isPresented: $isSigningIn) { SignInAgainView(workspace: workspace) }
        .task(id: workspace.needsSignIn) {
            // Whatever else is presented closes itself first; iOS shows one sheet at a time.
            if workspace.needsSignIn { try? await Task.sleep(for: .milliseconds(700)) }
            if !Task.isCancelled { isSigningIn = workspace.needsSignIn }
        }
    }
}

private struct NoticeBanner: View {
    @Bindable var workspace: Workspace
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        ZStack {
            if let notice = workspace.notice {
                Label(notice.text, systemImage: notice.tone == .success ? "checkmark.circle.fill" : "exclamationmark.triangle.fill")
                    .font(.callout)
                    .symbolRenderingMode(.multicolor)
                    .padding(.horizontal, 16)
                    .padding(.vertical, 12)
                    .background(.regularMaterial, in: RoundedRectangle(cornerRadius: 16))
                    .shadow(radius: 8, y: 2)
                    .padding(.horizontal)
                    .padding(.bottom, 60)
                    .transition(reduceMotion ? .opacity : .move(edge: .bottom).combined(with: .opacity))
                    .onTapGesture { workspace.notice = nil }
                    .task(id: notice.id) {
                        try? await Task.sleep(for: .seconds(notice.tone == .success ? 2.5 : 6))
                        if !Task.isCancelled, workspace.notice?.id == notice.id { workspace.notice = nil }
                    }
            }
        }
        .animation(.snappy, value: workspace.notice)
    }
}
