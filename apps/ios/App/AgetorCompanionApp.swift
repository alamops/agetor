import AgetorFeatures
import SwiftUI
import UIKit

@main
struct AgetorCompanionApp: App {
    @Environment(\.scenePhase) private var phase
    @UIApplicationDelegateAdaptor(AppDelegate.self) private var delegate

    var body: some Scene {
        WindowGroup { RootView(start: delegate.start) }
            .onChange(of: phase, initial: true) { delegate.start.phase = phase }
    }
}

/// Builds the app, which can fail while the phone is locked, and tells it when it is on screen.
@MainActor @Observable final class Start {
    private(set) var app: AppModel?
    private(set) var hasFailed = false
    @ObservationIgnored private var following: Task<Void, Never>?
    @ObservationIgnored private let cover = Cover()
    /// The sealed part of a notification that was tapped before the app could open it.
    @ObservationIgnored private var tap: String?

    @ObservationIgnored var phase = ScenePhase.inactive {
        didSet {
            guard phase != oldValue else { return }
            if phase == .background { app?.left() }
            follow(phase)
        }
    }

    init() {
        cover.watch { [weak self] in
            self?.app?.returned()
            return self?.app?.isLocked ?? false
        }
    }

    /// One change after the other, in the order in which they came.
    private func follow(_ phase: ScenePhase) {
        guard phase != .inactive else { return }
        let before = following
        following = Task {
            await before?.value
            if phase == .active { await becameActive() } else { await enteredBackground() }
        }
    }

    private func becameActive() async {
        if app == nil {
            do { app = AppModel(services: try Services.live()) } catch { return hasFailed = true }
            hasFailed = false
        }
        #if DEBUG
            if let app { await Seam.lock(app) }
        #endif
        await app?.load()
        await app?.becameActive()
        await Services.finishStart(app)
        await openTapped()
    }

    func tapped(_ sealed: String) {
        tap = sealed
        let before = following
        following = Task {
            await before?.value
            await openTapped()
        }
    }

    private func openTapped() async {
        guard let app, !app.isLoading, let sealed = tap else { return }
        tap = nil
        await app.open(push: sealed)
    }

    private func enteredBackground() async {
        // For the calls on their way.
        let time = UIApplication.shared.beginBackgroundTask()
        await app?.enteredBackground()
        UIApplication.shared.endBackgroundTask(time)
    }
}
