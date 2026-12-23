import SwiftUI
import UIKit
import VelocityKit

struct ImagePreview: View {
    let item: RemoteItem
    let isCurrent: Bool
    let onTap: () -> Void
    @Environment(Workspace.self) private var workspace
    @State private var image: UIImage?
    @State private var savedAt: Date?
    @State private var error: Error?

    var body: some View {
        ZStack {
            if let image {
                ZoomableImage(image: image, isCurrent: isCurrent, onTap: onTap)
                    .accessibilityElement()
                    .accessibilityLabel(item.name)
                    .accessibilityAddTraits(.isImage)
            } else if let error {
                LoadFailure(error: error, retry: load).foregroundStyle(.white)
            } else {
                FetchProgress(item: item).tint(.white).foregroundStyle(.white)
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .overlay(alignment: .bottom) { SavedCopyNote(savedAt: savedAt).padding(.bottom, 80) }
        .task(id: item.versionKey) { await load() }
        .onDisappear { image = nil } // pages far away shouldn't hold decoded photos
    }

    private func load() async {
        error = nil
        do {
            let url: URL
            if FileKind.fileExtension(item.name) == "cr3" {
                url = try await workspace.previews.rawPreview(item, client: workspace.client)
            } else {
                let file = try await workspace.localFile(for: item)
                url = file.url
                savedAt = file.savedAt
            }
            let decoded = await Task.detached(priority: .userInitiated) { ImageLoader.downsampled(url, maxPixels: 4096) }.value
            try Task.checkCancellation()
            guard let decoded else { throw VelocityError.operationFailed(message: "iOS can’t read this picture. Try opening it in another app.") }
            image = decoded
        } catch where !error.isCancellation {
            self.error = error
            workspace.note(error)
        } catch {}
    }
}

/// UIKit's scroll view, because SwiftUI has no zooming that also pans, bounces and rubber-bands.
struct ZoomableImage: UIViewRepresentable {
    let image: UIImage
    let isCurrent: Bool
    let onTap: () -> Void

    func makeCoordinator() -> Coordinator { Coordinator(onTap: onTap) }

    func makeUIView(context: Context) -> ZoomView {
        let view = ZoomView(frame: .zero)
        view.delegate = context.coordinator
        let double = UITapGestureRecognizer(target: context.coordinator, action: #selector(Coordinator.doubleTapped))
        double.numberOfTapsRequired = 2
        let single = UITapGestureRecognizer(target: context.coordinator, action: #selector(Coordinator.tapped))
        single.require(toFail: double)
        view.addGestureRecognizer(double)
        view.addGestureRecognizer(single)
        return view
    }

    func updateUIView(_ view: ZoomView, context: Context) {
        context.coordinator.onTap = onTap
        if view.imageView.image !== image { view.imageView.image = image }
        if !isCurrent, view.zoomScale != 1 { view.setZoomScale(1, animated: false) }
    }

    final class ZoomView: UIScrollView {
        let imageView = UIImageView()

        override init(frame: CGRect) {
            super.init(frame: frame)
            imageView.contentMode = .scaleAspectFit
            addSubview(imageView)
            maximumZoomScale = 6
            showsVerticalScrollIndicator = false
            showsHorizontalScrollIndicator = false
            contentInsetAdjustmentBehavior = .never
        }

        required init?(coder: NSCoder) { fatalError("not used from a storyboard") }

        override func layoutSubviews() {
            super.layoutSubviews()
            // Only at rest: while zoomed, the frame belongs to the scroll view.
            if zoomScale == 1, imageView.frame.size != bounds.size {
                imageView.frame = CGRect(origin: .zero, size: bounds.size)
                contentSize = bounds.size
            }
        }
    }

    final class Coordinator: NSObject, UIScrollViewDelegate {
        var onTap: () -> Void

        init(onTap: @escaping () -> Void) { self.onTap = onTap }

        func viewForZooming(in scrollView: UIScrollView) -> UIView? { (scrollView as? ZoomView)?.imageView }

        @objc func tapped() { onTap() }

        @objc func doubleTapped(_ gesture: UITapGestureRecognizer) {
            guard let view = gesture.view as? ZoomView else { return }
            if view.zoomScale > 1 { view.setZoomScale(1, animated: true); return }
            let point = gesture.location(in: view.imageView)
            let size = CGSize(width: view.bounds.width / 3, height: view.bounds.height / 3)
            view.zoom(to: CGRect(x: point.x - size.width / 2, y: point.y - size.height / 2, width: size.width, height: size.height), animated: true)
        }
    }
}
