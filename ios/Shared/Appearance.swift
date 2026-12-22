import SwiftUI
import VelocityKit

extension FileKind {
    var symbol: String {
        switch self {
        case .folder: return "folder.fill"
        case .image: return "photo"
        case .video: return "film"
        case .audio: return "waveform"
        case .pdf: return "doc.richtext"
        case .document: return "doc.text"
        case .code: return "chevron.left.forwardslash.chevron.right"
        case .text: return "text.alignleft"
        case .archive: return "archivebox"
        case .other: return "doc"
        }
    }

    var tint: Color {
        switch self {
        case .folder: return .accentColor
        case .image: return .teal
        case .video: return .pink
        case .audio: return .orange
        case .pdf: return .red
        case .document: return .blue
        case .code: return .purple
        case .text: return .gray
        case .archive: return .brown
        case .other: return .gray
        }
    }

    /// For filters and VoiceOver.
    var title: String {
        switch self {
        case .folder: return "Folders"
        case .image: return "Images"
        case .video: return "Videos"
        case .audio: return "Audio"
        case .pdf: return "PDFs"
        case .document: return "Documents"
        case .code: return "Code"
        case .text: return "Text"
        case .archive: return "Archives"
        case .other: return "Other"
        }
    }
}

struct KindIcon: View {
    let kind: FileKind
    var size: CGFloat = 40

    var body: some View {
        Image(systemName: kind.symbol)
            .font(.system(size: size * (kind == .folder ? 0.62 : 0.46)))
            .foregroundStyle(kind.tint)
            .frame(width: size, height: size)
            .background(kind == .folder ? Color.clear : kind.tint.opacity(0.12), in: RoundedRectangle(cornerRadius: size * 0.2))
            .accessibilityHidden(true)
    }
}

extension Drive {
    var symbol: String { isInternal ? "internaldrive" : "externaldrive" }
}

/// A failed load, with what went wrong and a way to try again.
struct LoadFailure: View {
    let error: Error
    let retry: () async -> Void

    var body: some View {
        ContentUnavailableView {
            Label(title, systemImage: symbol)
        } description: {
            Text(error.localizedDescription)
        } actions: {
            Button("Try Again") { Task { await retry() } }.buttonStyle(.bordered)
        }
    }

    private var isConnectivity: Bool { (error as? VelocityError)?.isConnectivity == true }
    private var title: String { isConnectivity ? "Can’t Reach Your Server" : "Couldn’t Load" }
    private var symbol: String { isConnectivity ? "wifi.slash" : "exclamationmark.triangle" }
}

extension Error {
    var isCancellation: Bool { self is CancellationError || (self as? URLError)?.code == .cancelled }
}
