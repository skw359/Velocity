import SwiftUI
import UIKit
import UniformTypeIdentifiers
import VelocityKit

/// Velocity in the system share sheet: pick a folder, and what was shared goes there.
final class ShareViewController: UIViewController {
    override func viewDidLoad() {
        super.viewDidLoad()
        let providers = (extensionContext?.inputItems as? [NSExtensionItem] ?? []).flatMap { $0.attachments ?? [] }
        let host = UIHostingController(rootView: ShareRoot(providers: providers) { [weak self] in
            self?.extensionContext?.completeRequest(returningItems: nil)
        })
        addChild(host)
        view.addSubview(host.view)
        host.view.frame = view.bounds
        host.view.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        host.didMove(toParent: self)
        isModalInPresentation = true
    }
}

private struct ShareRoot: View {
    let providers: [NSItemProvider]
    let close: () -> Void
    @State private var lock = AppLock()
    @State private var model = ShareModel()

    var body: some View {
        Group {
            if lock.isLocked {
                LockScreen(lock: lock).overlay(alignment: .topLeading) { Button("Cancel", action: close).padding() }
            } else {
                switch model.stage {
                case .preparing:
                    message(ProgressView("Preparing…"), button: "Cancel")
                case .unavailable(let reason):
                    message(ContentUnavailableView("Can’t Upload", systemImage: "exclamationmark.triangle", description: Text(reason)), button: "Close")
                case .choosing(let client, let account):
                    FolderPicker(client: client, account: account, title: model.title, actionTitle: "Upload", start: model.lastFolder,
                                 onCancel: { model.discard(); close() }) { folder in Task { await model.upload(to: folder) } }
                case .uploading:
                    UploadingView(model: model, close: close)
                case .finished:
                    message(ContentUnavailableView("Uploaded", systemImage: "checkmark.circle", description: Text(model.title)), button: "Done")
                        .task {
                            try? await Task.sleep(for: .seconds(1.2))
                            close()
                        }
                }
            }
        }
        .sheet(item: $model.question) { ConflictSheet(question: $0) }
        .task { await lock.askOnce() }
        .task(id: lock.isLocked) { if !lock.isLocked { await model.prepare(providers) } }
    }

    private func message(_ content: some View, button: String) -> some View {
        NavigationStack {
            content
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .toolbar { ToolbarItem(placement: .cancellationAction) { Button(button) { model.discard(); close() } } }
        }
    }
}

private struct UploadingView: View {
    let model: ShareModel
    let close: () -> Void

    var body: some View {
        NavigationStack {
            VStack(spacing: 16) {
                ProgressView(value: model.fraction).padding(.horizontal, 40)
                Text(model.problem ?? model.title).multilineTextAlignment(.center)
                Text("You can also let Velocity finish this. Open the app to continue it there.")
                    .font(.footnote).foregroundStyle(.secondary).multilineTextAlignment(.center)
                Button("Finish in Velocity") { Task { await model.handOver(); close() } }.buttonStyle(.bordered)
            }
            .padding()
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .navigationTitle("Uploading")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .cancellationAction) { Button("Cancel") { Task { await model.cancel(); close() } } } }
        }
    }
}

@MainActor @Observable
private final class ShareModel {
    enum Stage {
        case preparing
        case unavailable(String)
        case choosing(VelocityClient, Account)
        case uploading
        case finished
    }

    private(set) var stage = Stage.preparing
    private(set) var fraction = 0.0
    private(set) var problem: String?
    var question: ConflictQuestion?

    private var hasStarted = false
    private var client: VelocityClient?
    private var folder: UploadFolder?
    private var sources: [UploadSource] = []
    private var records: [UploadRecord] = []
    private var work: Task<Void, Never>?

    var title: String { sources.count == 1 ? sources[0].topLevelName : "\(sources.count) files" }

    var lastFolder: FolderRef {
        AppGroup.defaults.data(forKey: Preference.lastShareFolder).flatMap { try? JSONDecoder().decode(FolderRef.self, from: $0) } ?? FolderRef()
    }

    func prepare(_ providers: [NSItemProvider]) async {
        guard !hasStarted else { return }
        hasStarted = true
        do {
            guard AppGroup.isAvailable, let session = try KeychainSessionStore().load() else {
                stage = .unavailable("Open Velocity and sign in to your server first.")
                return
            }
            let client = VelocityClient(session: session, transport: URLSessionTransport())
            guard let account = try await client.currentAccount() else {
                stage = .unavailable("Your session has ended. Open Velocity and sign in again.")
                return
            }
            let folder = try UploadFolder(root: AppGroup.uploads(for: session.storageKey))
            self.client = client
            self.folder = folder
            for provider in providers { sources += try await Self.stage(provider, in: folder) }
            sources = UploadBatch.makingNamesUnique(sources)
            stage = sources.isEmpty ? .unavailable("There’s no file in what was shared.") : .choosing(client, account)
        } catch {
            discard()
            stage = .unavailable(error.localizedDescription)
        }
    }

    /// As a file on disk: an extension gets too little memory to hold a video.
    private static func stage(_ provider: NSItemProvider, in folder: UploadFolder) async throws -> [UploadSource] {
        let type = [UTType.movie, .image, .folder, .data].first { provider.hasItemConformingToTypeIdentifier($0.identifier) }
        guard let type else { return [] }
        return try await withCheckedThrowingContinuation { continuation in
            _ = provider.loadFileRepresentation(forTypeIdentifier: type.identifier) { url, error in
                // The file is gone once this returns, so it is copied right here.
                continuation.resume(with: Result {
                    guard let url else { throw error ?? CocoaError(.fileReadUnknown) }
                    return try folder.stageTree(url)
                })
            }
        }
    }

    func upload(to destination: FolderRef) async {
        guard let client, let folder else { return }
        do {
            let found = try await client.conflicts(in: destination, names: Set(sources.map(\.topLevelName)).sorted())
            var choices: [String: ConflictChoice] = [:]
            if !found.conflicts.isEmpty {
                let answer: [String: ConflictChoice]? = await withCheckedContinuation { continuation in
                    question = ConflictQuestion(conflicts: found.conflicts, folder: destination) { continuation.resume(returning: $0) }
                }
                guard let answer else { return }
                choices = answer
            }
            let batch = UploadBatch(sources: sources, destination: destination, choices: choices, conflicts: found)
            try await client.checkSpace(for: batch.operation)
            if !batch.foldersToReplace.isEmpty {
                _ = try await client.run(.delete(batch.foldersToReplace.map { RemoteItem(name: $0, type: .folder, folder: destination) }))
            }
            folder.discard(sources.filter { source in !batch.sources.contains { $0.file == source.file } })
            AppGroup.defaults.set(try? JSONEncoder().encode(destination), forKey: Preference.lastShareFolder)
            records = batch.records
            stage = .uploading
            work = Task { await send(client, folder) }
        } catch {
            discard()
            stage = .unavailable(error.localizedDescription)
        }
    }

    private func send(_ client: VelocityClient, _ folder: UploadFolder) async {
        let total = max(1, records.reduce(0) { $0 + $1.size })
        var finished: Int64 = 0
        for index in records.indices {
            do {
                let target = try await client.uploadTarget(for: records[index])
                records[index].operationID = target.operationID
                try Task.checkCancellation()
                let base = finished
                try await ChunkedUploader(client: client).upload(folder.url(for: records[index]), to: target) { [weak self] sent in
                    Task { @MainActor in self?.fraction = Double(base + sent) / Double(total) }
                }
                records[index].state = .done
                folder.discardFile(of: records[index])
                finished += records[index].size
            } catch {
                guard !Task.isCancelled else { return }
                problem = "\(records[index].name): \(error.localizedDescription)"
                return
            }
        }
        stage = .finished
    }

    private func stop() async {
        work?.cancel()
        await work?.value
        records.removeAll { $0.state == .done }
    }

    func handOver() async {
        await stop()
        if let folder, !records.isEmpty { try? folder.handOver(records) }
        records = []
        sources = []
    }

    func cancel() async {
        await stop()
        for record in records {
            folder?.discardFile(of: record)
            if let id = record.operationID { try? await client?.cancelOperation(id) }
        }
    }

    /// Only what never became an upload; those are looked after by `cancel` and `handOver`.
    func discard() {
        if records.isEmpty { folder?.discard(sources) }
        sources = []
    }
}
