import AgetorStore
import SwiftUI
import UIKit

/// Hides each window, with its sheets, while it is not in front, so that the app switcher shows nothing of a task.
@MainActor final class Cover: NSObject {
    private var windows: [ObjectIdentifier: UIWindow] = [:]
    private var arrive: () -> Bool = { false }

    /// `arrive` runs before a window is seen again, and says whether the app is locked.
    func watch(arrive: @escaping () -> Bool) {
        self.arrive = arrive
        let center = NotificationCenter.default
        center.addObserver(self, selector: #selector(lostFront), name: UIScene.willDeactivateNotification, object: nil)
        center.addObserver(self, selector: #selector(left), name: UIScene.didEnterBackgroundNotification, object: nil)
        center.addObserver(self, selector: #selector(cameToFront), name: UIScene.didActivateNotification, object: nil)
        center.addObserver(self, selector: #selector(ended), name: UIScene.didDisconnectNotification, object: nil)
    }

    @objc private func lostFront(_ notification: Notification) {
        // The prompt of Face ID takes the front too, and the user is still looking at what they approve.
        if !Biometry.isAsking { cover(notification.object) }
    }

    /// Also when the prompt was still there as the user left.
    @objc private func left(_ notification: Notification) { cover(notification.object) }

    @objc private func cameToFront(_ notification: Notification) {
        guard let scene = notification.object as? UIScene else { return }
        let isLocked = arrive()
        Task {
            // A sheet slides away when the lock comes, with what is on it.
            if isLocked { try? await Task.sleep(for: .milliseconds(600)) }
            if scene.activationState == .foregroundActive { uncover(scene) }
        }
    }

    @objc private func ended(_ notification: Notification) { if let scene = notification.object as? UIScene { uncover(scene) } }

    private func cover(_ scene: Any?) {
        guard let scene = scene as? UIWindowScene, windows[ObjectIdentifier(scene)] == nil else { return }
        let window = UIWindow(windowScene: scene)
        window.windowLevel = .alert + 1
        window.rootViewController = UIHostingController(rootView: CoverView())
        window.isHidden = false
        windows[ObjectIdentifier(scene)] = window
    }

    private func uncover(_ scene: UIScene) {
        guard let window = windows.removeValue(forKey: ObjectIdentifier(scene)) else { return }
        window.isHidden = true
        window.windowScene = nil
    }
}

struct CoverView: View {
    var body: some View {
        ZStack {
            Color(.systemBackground).ignoresSafeArea()
            Image(.logo).resizable().scaledToFit().frame(width: 72, height: 72)
        }
        .accessibilityHidden(true)
    }
}
