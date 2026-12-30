import AgetorFeatures
import AgetorStore
import SwiftUI
import UIKit

struct RootView: View {
    let start: Start
    /// Where the user is. It outlives the lock and a change of the window's size.
    @State private var place: Place?
    @State private var showsSettings = false
    @State private var backdrop = Backdrop()

    var body: some View {
        Group {
            if let app = start.app, !app.isLoading {
                if app.isLocked {
                    LockView(app: app)
                } else {
                    unlocked(app)
                }
            } else if start.hasFailed {
                ContentUnavailableView {
                    Label("Agetor can't open its data", systemImage: "lock.iphone")
                } description: {
                    Text("Unlock your phone, then open the app again.")
                }
            } else {
                CoverView()
            }
        }
        .onChange(of: (start.app?.mac).map { ObjectIdentifier($0) }, initial: true) {
            place = (start.app?.mac).map { Place(mac: $0) }
            if place == nil { showsSettings = false }
        }
        .environment(backdrop)
        .environment(start.app?.dictation)
        // Nobody touches the screen while they speak.
        .onChange(of: start.app?.dictation?.phase != nil) { _, isOn in UIApplication.shared.isIdleTimerDisabled = isOn }
    }

    @ViewBuilder private func unlocked(_ app: AppModel) -> some View {
        Group {
            if let place {
                MainView(app: app, place: place, showsSettings: $showsSettings)
            } else if app.macs.isEmpty {
                WelcomeView(app: app)
            } else {
                NavigationStack { SettingsView(app: app) }
            }
        }
        .darkened()
        .showsNotice(of: app, isInFront: !showsSettings)
    }
}

private struct LockView: View {
    let app: AppModel

    var body: some View {
        VStack(spacing: 24) {
            Image(.logo).resizable().scaledToFit().frame(width: 72, height: 72).accessibilityHidden(true)
            Text("Agetor is locked").font(.title2.bold())
            AsyncButton { await app.unlock() } label: {
                Label(Biometry.kind == .touchID ? "Unlock with Touch ID" : "Unlock with Face ID", systemImage: Biometry.kind == .touchID ? "touchid" : "faceid")
            }
            .buttonStyle(.borderedProminent)
            .controlSize(.large)
        }
        .padding()
        .task { await app.unlock() }
        .showsNotice(of: app)
    }
}

extension View {
    /// Tells what went wrong with the app itself. iOS shows nothing on a view that has a sheet over it, so then the sheet has to tell it.
    func showsNotice(of app: AppModel, isInFront: Bool = true) -> some View {
        alert(app.notice ?? "", isPresented: Binding { isInFront && app.notice != nil } set: { if !$0, isInFront { app.notice = nil } }) { Button("OK") {} }
    }
}
