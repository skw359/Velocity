import SwiftUI
import UIKit
import VelocityKit

struct TextPreview: View {
    let item: RemoteItem
    let actions: FileActions
    @Environment(Workspace.self) private var workspace
    @State private var text: String?
    @State private var original = ""
    @State private var version: RemoteItem?
    @State private var savedAt: Date?
    @State private var isTruncated = false
    @State private var isEditing = false
    @State private var isSaving = false
    @State private var error: Error?
    @State private var asksToOverwrite = false
    @State private var asksToDiscard = false

    static let limit: Int64 = 1024 * 1024

    private var canEdit: Bool { workspace.canWrite(item.drive) && !isTruncated && savedAt == nil && text != nil }

    var body: some View {
        Group {
            if let text {
                CodeTextView(text: Binding(get: { text }, set: { self.text = $0 }), fileExtension: FileKind.fileExtension(item.name), isEditable: isEditing)
                    .safeAreaInset(edge: .top, spacing: 0) {
                        if isTruncated {
                            Text("Showing the first 1 MB. Download the file to see the rest.").font(.caption).padding(8).frame(maxWidth: .infinity).background(.bar)
                        } else {
                            SavedCopyNote(savedAt: savedAt)
                        }
                    }
            } else if let error {
                if (error as? VelocityError) == .invalidResponse {
                    NoPreview(item: item, actions: actions, reason: "This doesn’t look like text.")
                } else {
                    LoadFailure(error: error, retry: load)
                }
            } else {
                FetchProgress(item: item).frame(maxWidth: .infinity, maxHeight: .infinity)
            }
        }
        .toolbar {
            if isEditing {
                ToolbarItem(placement: .topBarTrailing) {
                    Button { if text == original { isEditing = false } else { asksToDiscard = true } } label: { Text("Cancel") }
                }
                ToolbarItem(placement: .topBarTrailing) {
                    Button { Task { await save(overwriting: false) } } label: { if isSaving { ProgressView() } else { Text("Save").bold() } }
                        .disabled(isSaving || text == original)
                }
            } else if canEdit {
                ToolbarItem(placement: .topBarTrailing) { Button("Edit") { isEditing = true } }
            }
        }
        .confirmationDialog("Discard your changes?", isPresented: $asksToDiscard, titleVisibility: .visible) {
            Button("Discard Changes", role: .destructive) { text = original; isEditing = false }
        }
        .confirmationDialog("This file has changed on your server", isPresented: $asksToOverwrite, titleVisibility: .visible) {
            Button("Save Anyway", role: .destructive) { Task { await save(overwriting: true) } }
        } message: { Text("Someone or something else saved it after you opened it. Saving replaces their version.") }
        .interactiveDismissDisabled(isEditing)
        .task { if text == nil { await load() } }
    }

    private func load() async {
        error = nil
        do {
            // Taken first: an edit in between is then noticed when saving.
            if workspace.isOnline { version = try await current() }
            let data: Data
            if let size = version?.size ?? item.size, size > Self.limit, workspace.isOnline {
                data = try await workspace.client.bytes(item, range: 0...(Self.limit - 1))
                isTruncated = true
            } else {
                let file = try await workspace.localFile(for: version ?? item)
                savedAt = file.savedAt
                data = try Data(contentsOf: file.url)
            }
            guard let decoded = Self.decode(data, mayEndEarly: isTruncated) else { throw VelocityError.invalidResponse }
            original = decoded
            text = decoded
        } catch where !error.isCancellation {
            self.error = error
            workspace.note(error)
        } catch {}
    }

    private func current() async throws -> RemoteItem? { try await workspace.client.list(item.folder).first { $0.name == item.name } }

    /// The server writes unconditionally, so this looks for someone else's edit just before.
    private func save(overwriting: Bool) async {
        guard let text else { return }
        isSaving = true
        defer { isSaving = false }
        do {
            if !overwriting {
                let now = try await current()
                guard let now, now.modified == version?.modified, now.size == version?.size else { asksToOverwrite = true; return }
            }
            try await workspace.client.saveText(text, to: item)
            original = text
            version = try? await current()
            isEditing = false
            workspace.changed([item.folder])
            workspace.show("Saved")
        } catch { workspace.report(error) }
    }

    /// UTF-8 only, since that is what gets saved: anything else would be altered by an edit.
    static func decode(_ data: Data, mayEndEarly: Bool) -> String? {
        if let text = String(data: data, encoding: .utf8) { return text }
        guard mayEndEarly else { return nil }
        for cut in 1...3 where data.count > cut { if let text = String(data: data.dropLast(cut), encoding: .utf8) { return text } }
        return nil
    }
}

private struct CodeTextView: UIViewRepresentable {
    @Binding var text: String
    let fileExtension: String
    let isEditable: Bool
    /// Colouring more than this makes opening the file noticeably slow.
    private static let highlightLimit = 200_000

    func makeCoordinator() -> Coordinator { Coordinator(self) }

    func makeUIView(context: Context) -> UITextView {
        let view = UITextView()
        view.delegate = context.coordinator
        view.autocorrectionType = .no
        view.autocapitalizationType = .none
        view.smartQuotesType = .no
        view.smartDashesType = .no
        view.adjustsFontForContentSizeCategory = true
        view.alwaysBounceVertical = true
        view.keyboardDismissMode = .interactive
        view.textContainerInset = UIEdgeInsets(top: 12, left: 8, bottom: 40, right: 8)
        view.attributedText = styled(text)
        return view
    }

    func updateUIView(_ view: UITextView, context: Context) {
        context.coordinator.parent = self
        if view.isEditable != isEditable {
            view.isEditable = isEditable
            if isEditable { view.becomeFirstResponder() } else { view.resignFirstResponder(); view.attributedText = styled(text) }
        }
        if view.text != text { view.attributedText = styled(text) }
    }

    private func styled(_ text: String) -> NSAttributedString {
        let font = UIFontMetrics(forTextStyle: .body).scaledFont(for: .monospacedSystemFont(ofSize: 13, weight: .regular))
        let result = NSMutableAttributedString(string: text, attributes: [.font: font, .foregroundColor: UIColor.label])
        guard text.utf16.count <= Self.highlightLimit else { return result }
        for span in SyntaxHighlighter.spans(in: text, fileExtension: fileExtension) {
            let color: UIColor
            switch span.token {
            case .comment: color = .secondaryLabel
            case .string: color = .systemRed
            case .number: color = .systemBlue
            case .keyword: color = .systemPurple
            }
            result.addAttribute(.foregroundColor, value: color, range: NSRange(location: span.start, length: span.length))
        }
        return result
    }

    final class Coordinator: NSObject, UITextViewDelegate {
        var parent: CodeTextView
        init(_ parent: CodeTextView) { self.parent = parent }
        func textViewDidChange(_ view: UITextView) { parent.text = view.text }
    }
}
