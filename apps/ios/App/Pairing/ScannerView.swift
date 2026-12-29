import AVFoundation
import SwiftUI
import UIKit

/// The picture of the camera, and the text of every QR code in it.
struct ScannerView: UIViewRepresentable {
    let found: @MainActor (String) -> Void

    func makeUIView(context: Context) -> CameraView { CameraView(found: found) }
    func updateUIView(_ view: CameraView, context: Context) { view.found = found }
    static func dismantleUIView(_ view: CameraView, coordinator: ()) { view.stop() }
}

final class CameraView: UIView, @preconcurrency AVCaptureMetadataOutputObjectsDelegate {
    var found: @MainActor (String) -> Void
    /// Starts and stops on a queue of its own, because both block for a while.
    private let session = AVCaptureSession()
    private let queue = DispatchQueue(label: "dev.agetor.companion.camera")
    private var rotation: AVCaptureDevice.RotationCoordinator?
    private var watching: NSKeyValueObservation?
    private var last: (text: String, at: Date)?

    override static var layerClass: AnyClass { AVCaptureVideoPreviewLayer.self }
    private var preview: AVCaptureVideoPreviewLayer { layer as! AVCaptureVideoPreviewLayer }

    init(found: @escaping @MainActor (String) -> Void) {
        self.found = found
        super.init(frame: .zero)
        backgroundColor = .black
        preview.videoGravity = .resizeAspectFill
        start()
    }

    required init?(coder: NSCoder) { nil }

    private func start() {
        guard let camera = AVCaptureDevice.default(for: .video), let input = try? AVCaptureDeviceInput(device: camera), session.canAddInput(input) else { return }
        let output = AVCaptureMetadataOutput()
        session.beginConfiguration()
        session.addInput(input)
        if session.canAddOutput(output) {
            session.addOutput(output)
            output.setMetadataObjectsDelegate(self, queue: .main)
            output.metadataObjectTypes = output.availableMetadataObjectTypes.filter { $0 == .qr }
        }
        session.commitConfiguration()
        preview.session = session
        // Keeps the picture upright, also when a phone that folds shows the app on its other display.
        let rotation = AVCaptureDevice.RotationCoordinator(device: camera, previewLayer: preview)
        self.rotation = rotation
        turn(rotation.videoRotationAngleForHorizonLevelPreview)
        watching = rotation.observe(\.videoRotationAngleForHorizonLevelPreview, options: .new) { [weak self] _, change in
            guard let angle = change.newValue else { return }
            Task { @MainActor in self?.turn(angle) }
        }
        run { $0.startRunning() }
    }

    func stop() {
        watching = nil
        run { $0.stopRunning() }
    }

    private func run(_ work: @escaping @Sendable (AVCaptureSession) -> Void) {
        nonisolated(unsafe) let session = session
        queue.async { work(session) }
    }

    private func turn(_ angle: CGFloat) {
        guard let connection = preview.connection, connection.isVideoRotationAngleSupported(angle) else { return }
        connection.videoRotationAngle = angle
    }

    func metadataOutput(_ output: AVCaptureMetadataOutput, didOutput objects: [AVMetadataObject], from connection: AVCaptureConnection) {
        guard let text = objects.lazy.compactMap({ ($0 as? AVMetadataMachineReadableCodeObject)?.stringValue }).first else { return }
        // The same code comes many times a second.
        if let last, last.text == text, last.at.timeIntervalSinceNow > -2 { return }
        last = (text, .now)
        found(text)
    }
}
