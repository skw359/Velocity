import SwiftUI
import VelocityKit

struct DuplicatesView: View {
    let workspace: Workspace
    @State private var scan: DuplicateScan?
    @State private var hasLoaded = false
    @State private var error: Error?
    @State private var drive = FolderRef.internalDrive
    @State private var minimumSize: Int64 = 1024 * 1024
    @State private var chosen: Set<Int> = []
    @State private var asksToDelete = false
    @State private var isDeleting = false

    private var groups: [DuplicateScan.Group] { scan?.result?.groups ?? [] }
    private var freed: Int64 {
        groups.reduce(0) { sum, group in sum + group.size * Int64(group.files.filter { chosen.contains($0.id) }.count) }
    }

    var body: some View {
        List {
            Section {
                Picker("Drive", selection: $drive) { ForEach(workspace.drives) { Text($0.title).tag($0.id) } }
                Picker("Ignore files under", selection: $minimumSize) {
                    Text("1 KB").tag(Int64(1024))
                    Text("1 MB").tag(Int64(1024 * 1024))
                    Text("10 MB").tag(Int64(10 * 1024 * 1024))
                    Text("100 MB").tag(Int64(100 * 1024 * 1024))
                }
                if scan?.status.isActive == true {
                    if let progress = scan?.progress {
                        if progress.bytesTotal > 0 { ProgressView(value: min(1, Double(progress.bytesDone) / Double(progress.bytesTotal))) }
                        Text("\(progress.files.formatted()) files looked at").font(.caption).foregroundStyle(.secondary)
                    } else {
                        ProgressView()
                    }
                    Button("Stop", role: .destructive) { perform { try await workspace.client.cancelDuplicateScan() } }
                } else {
                    Button(scan == nil ? "Look for Duplicates" : "Look Again") {
                        chosen = []
                        perform { scan = try await workspace.client.startDuplicateScan(drive: drive, minimumSize: minimumSize) }
                    }
                }
            } footer: {
                if let error { Text(error.localizedDescription).foregroundStyle(.red) }
                if let failure = scan?.error { Text(failure).foregroundStyle(.red) }
            }
            if let result = scan?.result {
                Section {
                    LabeledContent("Could be freed", value: ByteFormat.string(result.totalWasted))
                    LabeledContent("Sets of identical files", value: result.totalGroups.formatted())
                    if !groups.isEmpty, canDelete {
                        Button("Select All but the Oldest of Each") { selectExtras() }
                    }
                }
                ForEach(groups) { group in
                    Section("\(group.copies) copies · \(ByteFormat.string(group.size)) each") {
                        ForEach(group.files) { file in row(file, group) }
                    }
                }
                if result.totalGroups > groups.count { Text("Showing the \(groups.count) sets that take the most space.").foregroundStyle(.secondary) }
            }
        }
        .navigationTitle("Duplicates")
        .navigationBarTitleDisplayMode(.inline)
        .safeAreaInset(edge: .bottom) {
            if !chosen.isEmpty {
                Button(role: .destructive) { asksToDelete = true } label: {
                    Text("Move \(chosen.count) to Trash (\(ByteFormat.string(freed)))").frame(maxWidth: .infinity)
                }
                .buttonStyle(.borderedProminent)
                .controlSize(.large)
                .disabled(isDeleting)
                .padding()
                .background(.bar)
            }
        }
        .confirmationDialog("Move \(chosen.count) files to the Trash?", isPresented: $asksToDelete, titleVisibility: .visible) {
            Button("Move to Trash", role: .destructive) { clean() }
        } message: { Text("At least one copy of each file stays.") }
        .task(id: scan?.status.isActive) { await follow() }
    }

    private var canDelete: Bool { scan.map { workspace.canWrite($0.drive) } ?? false }

    private func row(_ file: DuplicateScan.File, _ group: DuplicateScan.Group) -> some View {
        Button {
            if chosen.contains(file.id) { chosen.remove(file.id) } else { chosen.insert(file.id) }
        } label: {
            HStack(spacing: 12) {
                if canDelete { SelectionMark(isSelected: chosen.contains(file.id)) }
                VStack(alignment: .leading, spacing: 2) {
                    Text(file.name).foregroundStyle(.primary).lineLimit(1).truncationMode(.middle)
                    Text(file.path).font(.caption).foregroundStyle(.secondary).lineLimit(1).truncationMode(.middle)
                    if let date = file.mtime { Text(date.formatted(date: .abbreviated, time: .shortened)).font(.caption).foregroundStyle(.secondary) }
                }
            }
        }
        // The last remaining copy can't be chosen; the server would refuse it as well.
        .disabled(!canDelete || file.removing || (!chosen.contains(file.id) && group.files.filter { !chosen.contains($0.id) && !$0.removing }.count <= 1))
        .accessibilityAddTraits(chosen.contains(file.id) ? .isSelected : [])
    }

    private func selectExtras() {
        chosen = Set(groups.flatMap { group in
            group.files.filter { !$0.removing }.sorted { ($0.mtime ?? .distantPast) < ($1.mtime ?? .distantPast) }.dropFirst().map(\.id)
        })
    }

    private func follow() async {
        repeat {
            do {
                scan = try await workspace.client.duplicateScan()
                if !hasLoaded, let scan { drive = scan.drive }
                hasLoaded = true
                error = nil
            } catch where !error.isCancellation {
                self.error = error
                workspace.note(error)
            } catch {}
            guard scan?.status.isActive == true else { return }
            try? await Task.sleep(for: .seconds(1))
        } while !Task.isCancelled
    }

    private func perform(_ body: @escaping () async throws -> Void) {
        Task {
            do {
                error = nil
                try await body()
                scan = try await workspace.client.duplicateScan()
            } catch {
                self.error = error
                workspace.note(error)
            }
        }
    }

    private func clean() {
        guard let scan else { return }
        let files = chosen
        isDeleting = true
        Task {
            defer { isDeleting = false }
            do {
                let result = try await workspace.client.cleanDuplicates(scan: scan, files: files)
                chosen = []
                let skipped = result.skipped > 0 ? " \(result.skipped) had changed and were left alone." : ""
                workspace.show("Moving \(files.count - result.skipped) files to the Trash.\(skipped)")
                workspace.operations.refreshSoon()
                self.scan = try await workspace.client.duplicateScan()
            } catch { workspace.report(error) }
        }
    }
}
