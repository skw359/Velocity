import SwiftUI
import VelocityKit

/// Names that are already taken at the destination, to be answered before anything is sent.
struct ConflictQuestion: Identifiable {
    let id = UUID()
    let conflicts: [NameConflicts.Conflict]
    let folder: FolderRef
    /// Nil when the user cancels the whole thing.
    let answer: ([String: ConflictChoice]?) -> Void
}

struct ConflictSheet: View {
    let question: ConflictQuestion
    @State private var choices: [String: ConflictChoice] = [:]
    @Environment(\.dismiss) private var dismiss

    private func choice(_ name: String) -> Binding<ConflictChoice> {
        Binding(get: { choices[name] ?? .keepBoth }, set: { choices[name] = $0 })
    }

    var body: some View {
        NavigationStack {
            List {
                if question.conflicts.count > 1 {
                    Section {
                        Button("Keep Both for All") { setAll(.keepBoth) }
                        Button("Replace All") { setAll(.replace) }
                        Button("Skip All") { setAll(.skip) }
                    }
                }
                Section {
                    ForEach(question.conflicts) { conflict in
                        Picker(selection: choice(conflict.name)) {
                            Text("Keep Both").tag(ConflictChoice.keepBoth)
                            Text("Replace").tag(ConflictChoice.replace)
                            Text("Skip").tag(ConflictChoice.skip)
                        } label: {
                            Label(conflict.name, systemImage: conflict.type == .folder ? "folder" : "doc")
                        }
                    }
                } footer: {
                    Text("Anything you replace goes to the Trash on your server, where you can restore it.")
                }
            }
            .navigationTitle(question.conflicts.count == 1 ? "Already There" : "\(question.conflicts.count) Already There")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel") { finish(nil) } }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Continue") {
                        finish(Dictionary(uniqueKeysWithValues: question.conflicts.map { ($0.name, choices[$0.name] ?? .keepBoth) }))
                    }
                }
            }
        }
        .interactiveDismissDisabled()
        .presentationDetents([.medium, .large])
    }

    private func setAll(_ choice: ConflictChoice) {
        for conflict in question.conflicts { choices[conflict.name] = choice }
    }

    private func finish(_ answer: [String: ConflictChoice]?) {
        question.answer(answer)
        dismiss()
    }
}
