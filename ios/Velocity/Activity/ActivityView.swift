import SwiftUI
import VelocityKit

struct ActivityView: View {
    @Environment(Workspace.self) private var workspace

    var body: some View {
        let uploads = workspace.uploads, downloads = workspace.downloads, operations = workspace.operations
        NavigationStack {
            List {
                if !uploads.records.isEmpty {
                    Section {
                        ForEach(uploads.records.reversed()) { UploadRow(record: $0) }
                    } header: {
                        HStack {
                            Text("Uploads")
                            Spacer()
                            Menu {
                                if uploads.isActive { Button("Pause All") { uploads.pauseAll() } }
                                if uploads.records.contains(where: { $0.state == .paused || $0.state == .failed }) {
                                    Button("Resume All") { uploads.resumeAll() }
                                }
                                Button("Clear Finished") { uploads.clearFinished() }
                            } label: { Label("Upload Options", systemImage: "ellipsis.circle").labelStyle(.iconOnly) }
                        }
                    } footer: {
                        if uploads.isActive {
                            Text("Uploads are fastest with Velocity open. When you leave it, iOS sends the next part by itself, when and as fast as it decides; the rest continues when you come back.")
                        }
                    }
                }
                if !downloads.records.isEmpty {
                    Section {
                        ForEach(downloads.records.reversed()) { DownloadRow(record: $0) }
                    } header: {
                        HStack {
                            Text("Downloads")
                            Spacer()
                            Button("Clear Finished") { downloads.clearFinished() }.font(.caption)
                        }
                    }
                }
                if !operations.failed.isEmpty {
                    Section("Didn’t Work") {
                        ForEach(operations.failed) { failure in
                            HStack {
                                VStack(alignment: .leading, spacing: 2) {
                                    Text(failure.title)
                                    Text(failure.message).font(.caption).foregroundStyle(.red)
                                }
                                Spacer()
                                Button("Retry") { Task { await operations.retry(failure) } }.buttonStyle(.bordered)
                            }
                            .swipeActions { Button("Dismiss") { operations.dismiss(failure) } }
                        }
                    }
                }
                if !operations.active.isEmpty {
                    Section("On Your Server Now") {
                        ForEach(operations.active) { OperationRow(operation: $0) }
                    }
                }
                Section("Recent on Your Server") {
                    if operations.past.isEmpty {
                        if let error = operations.error {
                            Text(error.localizedDescription).foregroundStyle(.secondary)
                        } else {
                            Text(operations.hasLoaded ? "Nothing yet." : "Loading…").foregroundStyle(.secondary)
                        }
                    }
                    ForEach(operations.past) { OperationRow(operation: $0) }
                }
            }
            .navigationTitle("Activity")
            .refreshable { await operations.load() }
            .task {
                while !Task.isCancelled {
                    await operations.load()
                    try? await Task.sleep(for: .seconds(operations.active.isEmpty ? 10 : 2))
                }
            }
        }
    }
}

struct UploadRow: View {
    let record: UploadRecord
    @Environment(Workspace.self) private var workspace

    private var status: String {
        switch record.state {
        case .waiting: return record.message ?? "Waiting"
        case .uploading: return "\(ByteFormat.string(record.sent)) of \(ByteFormat.string(record.size))"
        case .paused: return "Paused at \(record.fraction.formatted(.percent.precision(.fractionLength(0))))"
        case .failed: return record.message ?? "Failed"
        case .done: return "Uploaded to \(workspace.title(of: record.folder))"
        }
    }

    var body: some View {
        TransferRow(symbol: "arrow.up.circle", name: record.name, status: status, isFailure: record.state == .failed,
                    fraction: record.state == .uploading || record.state == .paused ? record.fraction : nil) {
            switch record.state {
            case .waiting, .uploading: Button { workspace.uploads.pause(record) } label: { Label("Pause", systemImage: "pause.circle") }
            case .paused: Button { workspace.uploads.resume(record) } label: { Label("Resume", systemImage: "play.circle") }
            case .failed: Button { workspace.uploads.resume(record) } label: { Label("Retry", systemImage: "arrow.clockwise.circle") }
            case .done: Image(systemName: "checkmark.circle.fill").foregroundStyle(.green).accessibilityLabel("Finished")
            }
        }
        .swipeActions {
            if record.state.isUnfinished { Button("Cancel", role: .destructive) { workspace.uploads.cancel(record) } }
        }
    }
}

struct DownloadRow: View {
    let record: DownloadRecord
    @Environment(Workspace.self) private var workspace
    @State private var shared: URL?

    private var status: String {
        switch record.state {
        case .waiting: return record.message ?? "Waiting"
        case .downloading:
            if let size = record.expectedSize { return "\(ByteFormat.string(record.received)) of \(ByteFormat.string(size))" }
            return "\(ByteFormat.string(record.received)) so far" + (record.items.count > 1 ? " · keep Velocity open" : "")
        case .failed: return record.message ?? "Failed"
        case .done: return record.purpose == .offline ? "Available offline" : "In Files › Velocity › Downloads"
        }
    }

    var body: some View {
        TransferRow(symbol: "arrow.down.circle", name: record.savedName ?? record.name, status: status, isFailure: record.state == .failed,
                    fraction: record.state == .downloading ? record.fraction : nil) {
            switch record.state {
            case .waiting, .downloading: ProgressView()
            case .failed: Button { workspace.downloads.retry(record) } label: { Label("Retry", systemImage: "arrow.clockwise.circle") }
            case .done:
                if let url = workspace.downloads.location(of: record) {
                    Button { shared = url } label: { Label("Share", systemImage: "square.and.arrow.up") }
                }
            }
        }
        .swipeActions {
            Button(record.state.isUnfinished ? "Cancel" : "Remove from List", role: record.state.isUnfinished ? .destructive : nil) {
                workspace.downloads.cancel(record)
            }
        }
        .sheet(isPresented: Binding(get: { shared != nil }, set: { if !$0 { shared = nil } })) {
            if let shared { ActivitySheet(items: [shared]).ignoresSafeArea().presentationDetents([.medium, .large]) }
        }
    }
}

private struct TransferRow<Trailing: View>: View {
    let symbol: String
    let name: String
    let status: String
    let isFailure: Bool
    let fraction: Double?
    @ViewBuilder let trailing: Trailing

    var body: some View {
        HStack(spacing: 12) {
            Image(systemName: symbol).foregroundStyle(.secondary).accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 4) {
                Text(name).lineLimit(1).truncationMode(.middle)
                if let fraction { ProgressView(value: fraction).accessibilityHidden(true) }
                Text(status).font(.caption).foregroundStyle(isFailure ? Color.red : Color.secondary)
            }
            Spacer(minLength: 0)
            trailing.labelStyle(.iconOnly).buttonStyle(.borderless).font(.title3)
        }
    }
}

private struct OperationRow: View {
    let operation: ServerOperation
    @Environment(Workspace.self) private var workspace

    var body: some View {
        HStack(spacing: 12) {
            Image(systemName: operation.type.symbol).foregroundStyle(.secondary).frame(width: 24).accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 4) {
                Text(title).lineLimit(2)
                if !operation.status.isFinal { ProgressView(value: operation.fraction).accessibilityHidden(true) }
                Text(status).font(.caption).foregroundStyle(operation.status == .failed ? Color.red : Color.secondary)
            }
            Spacer(minLength: 0)
            if !operation.status.isFinal {
                Button { Task { await workspace.operations.cancel(operation) } } label: { Label("Cancel", systemImage: "xmark.circle") }
                    .labelStyle(.iconOnly).buttonStyle(.borderless)
            }
        }
        .accessibilityElement(children: .combine)
    }

    private var title: String {
        let name = operation.items?.first?.name
        return "\(operation.type.title) \(operation.itemCount == 1 ? name.map { "“\($0)”" } ?? "1 item" : "\(operation.itemCount) items")"
    }

    private var status: String {
        let when = (operation.finishedAt ?? operation.createdAt)?.formatted(.relative(presentation: .named)) ?? ""
        switch operation.status {
        case .pending: return "Waiting"
        case .running: return operation.message ?? "\(Int(operation.progress))%"
        case .completed: return when
        case .failed: return operation.error ?? "Failed"
        case .canceled: return "Cancelled \(when)"
        case .interrupted: return "Interrupted \(when)"
        }
    }
}

extension OperationType {
    var title: String {
        switch self {
        case .copy: return "Copy"
        case .move: return "Move"
        case .duplicate: return "Duplicate"
        case .upload: return "Upload"
        case .extract: return "Extract"
        case .compress: return "Compress"
        case .delete: return "Delete"
        case .rename: return "Rename"
        case .createFolder: return "New folder"
        case .createFile: return "New file"
        case .unknown: return "Work on"
        }
    }

    var symbol: String {
        switch self {
        case .copy, .duplicate: return "doc.on.doc"
        case .move: return "folder"
        case .upload: return "arrow.up.circle"
        case .extract, .compress: return "archivebox"
        case .delete: return "trash"
        case .rename: return "pencil"
        case .createFolder: return "folder.badge.plus"
        case .createFile: return "doc.badge.plus"
        case .unknown: return "gearshape"
        }
    }
}
