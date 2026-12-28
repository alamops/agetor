import AgetorFeatures
import SwiftUI
import UIKit

@main
struct AgetorCompanionApp: App {
    @Environment(\.scenePhase) private var phase
    @State private var start = Start()

    var body: some Scene {
        WindowGroup { RootView(start: start) }
            .onChange(of: phase, initial: true) { start.phase = phase }
    }
}

/// Builds the app, which can fail while the phone is locked, and tells it when it is on screen.
@MainActor @Observable final class Start {
    private(set) var app: AppModel?
    private(set) var hasFailed = false
    @ObservationIgnored private var following: Task<Void, Never>?
    @ObservationIgnored private let cover = Cover()

    @ObservationIgnored var phase = ScenePhase.inactive {
        didSet {
            guard phase != oldValue else { return }
            cover.isOn = phase != .active
            follow(phase)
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
        await app?.load()
        await app?.becameActive()
        await Services.finishStart(app)
    }

    private func enteredBackground() async {
        // For the calls on their way.
        let time = UIApplication.shared.beginBackgroundTask()
        await app?.enteredBackground()
        UIApplication.shared.endBackgroundTask(time)
    }
}
