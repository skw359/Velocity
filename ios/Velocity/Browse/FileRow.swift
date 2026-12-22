import SwiftUI
import VelocityKit

struct FileRow: View {
    let item: RemoteItem
    var detail: String?
    var isSelected: Bool?
    let action: () -> Void
    @Environment(Workspace.self) private var workspace

    var body: some View {
        Button(action: action) {
            HStack(spacing: 12) {
                if let isSelected { SelectionMark(isSelected: isSelected) }
                Thumbnail(item: item)
                VStack(alignment: .leading, spacing: 2) {
                    Text(item.name).lineLimit(2).truncationMode(.middle)
                    HStack(spacing: 5) {
                        OfflineBadge(state: workspace.offlineState(of: item))
                        Text(detail ?? item.summary)
                    }
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
                }
                Spacer(minLength: 0)
                if item.isFolder, isSelected == nil {
                    Image(systemName: "chevron.right").font(.caption.weight(.semibold)).foregroundStyle(.tertiary).accessibilityHidden(true)
                }
            }
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityElement(children: .combine)
        .accessibilityHint(item.isFolder ? "Opens the folder" : "Opens the file")
        .accessibilityAddTraits(isSelected == true ? .isSelected : [])
    }
}

struct FileTile: View {
    let item: RemoteItem
    var isSelected: Bool?
    let action: () -> Void
    @Environment(Workspace.self) private var workspace

    var body: some View {
        Button(action: action) {
            VStack(spacing: 6) {
                Thumbnail(item: item, size: 92)
                    .overlay(alignment: .topTrailing) {
                        if let isSelected { SelectionMark(isSelected: isSelected).padding(4) }
                    }
                Text(item.name).font(.caption).lineLimit(2).truncationMode(.middle).multilineTextAlignment(.center)
                HStack(spacing: 3) {
                    OfflineBadge(state: workspace.offlineState(of: item))
                    if let size = item.size, !item.isFolder { Text(ByteFormat.string(size)) }
                }
                .font(.caption2)
                .foregroundStyle(.secondary)
            }
            .frame(maxWidth: .infinity, alignment: .top)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityElement(children: .combine)
        .accessibilityAddTraits(isSelected == true ? .isSelected : [])
    }
}

struct SelectionMark: View {
    let isSelected: Bool

    var body: some View {
        Image(systemName: isSelected ? "checkmark.circle.fill" : "circle")
            .font(.title3)
            .foregroundStyle(isSelected ? Color.accentColor : Color.secondary)
            .accessibilityHidden(true)
    }
}

struct OfflineBadge: View {
    let state: OfflineState

    var body: some View {
        switch state {
        case .notSaved: EmptyView()
        case .saved: Image(systemName: "arrow.down.circle.fill").foregroundStyle(.green).accessibilityLabel("Kept offline")
        case .outdated:
            Image(systemName: "arrow.triangle.2.circlepath.circle.fill").foregroundStyle(.orange).accessibilityLabel("Offline copy is out of date")
        }
    }
}

extension RemoteItem {
    var summary: String {
        var parts: [String] = []
        if !isFolder, let size { parts.append(ByteFormat.string(size)) }
        if let modified { parts.append(modified.formatted(date: .abbreviated, time: .shortened)) }
        return parts.joined(separator: " · ")
    }
}
