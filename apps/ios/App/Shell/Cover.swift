import AgetorStore
import SwiftUI
import UIKit

/// Hides every window, with its sheets, while the app is not in front, so that the app switcher shows nothing of a task.
@MainActor final class Cover {
    private var windows: [UIWindow] = []

    var isOn = false {
        didSet {
            guard isOn != oldValue else { return }
            for window in windows { window.isHidden = true }
            windows = []
            // The prompt of Face ID takes the front too, and the user is still looking at what they approve.
            guard isOn, !Biometry.isAsking else { return }
            windows = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.map { scene in
                let window = UIWindow(windowScene: scene)
                window.windowLevel = .alert + 1
                window.rootViewController = UIHostingController(rootView: CoverView())
                window.isHidden = false
                return window
            }
        }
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
