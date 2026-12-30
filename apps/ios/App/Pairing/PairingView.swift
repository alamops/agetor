import AgetorFeatures
import AgetorModels
import AgetorStore
import AVFoundation
import SwiftUI
import UIKit

/// From the camera to a paired Mac, step by step.
struct PairingView: View {
    let app: AppModel
    @State private var model: PairingModel
    @Environment(\.dismiss) private var dismiss

    init(app: AppModel) {
        self.app = app
        _model = State(initialValue: PairingModel(services: app.services, name: UIDevice.current.name))
    }

    var body: some View {
        NavigationStack {
            step
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .navigationTitle("Pair a computer")
                .navigationBarTitleDisplayMode(.inline)
                .toolbar {
                    ToolbarItem(placement: .cancellationAction) {
                        if !isDone {
                            Button("Cancel") {
                                model.cancel()
                                dismiss()
                            }
                            .keyboardShortcut(.cancelAction)
                        }
                    }
                }
        }
        .interactiveDismissDisabled(model.phase != .scanning)
        // The code that a person compares must stay on screen.
        .onAppear { UIApplication.shared.isIdleTimerDisabled = true }
        .onDisappear {
            UIApplication.shared.isIdleTimerDisabled = false
            // The lock can take this screen away before the button is pressed.
            if case .done(let mac) = model.phase { Task { await app.paired(mac) } } else { model.cancel() }
        }
    }

    private var isDone: Bool { if case .done = model.phase { true } else { false } }

    @ViewBuilder private var step: some View {
        switch model.phase {
        case .scanning: Scanning(model: model)
        case .naming: Naming(model: model)
        case .connecting:
            VStack(spacing: 16) {
                ProgressView().controlSize(.large)
                Text("Connecting to your computer")
            }
        case .code(let code): Code(code: code, until: model.expiresAt)
        case .failed(let text):
            ContentUnavailableView {
                Label("Not paired", systemImage: "xmark.circle")
            } description: {
                Text(text)
            } actions: {
                Button("Scan a new code") { model.again() }.buttonStyle(.borderedProminent)
            }
        case .done(let mac):
            ContentUnavailableView {
                Label("Paired", systemImage: "checkmark.circle")
            } description: {
                Text("This phone can now \(mac.level.words). To change that, pair it again and choose another level on your computer.")
            } actions: {
                AsyncButton {
                    await app.paired(mac)
                    dismiss()
                } label: {
                    Text("Go to the inbox")
                }
                .buttonStyle(.borderedProminent)
            }
        }
    }
}

private struct Scanning: View {
    let model: PairingModel
    @State private var isAllowed: Bool?
    @Environment(\.openURL) private var openURL

    var body: some View {
        VStack(spacing: 16) {
            switch isAllowed {
            case true?:
                ScannerView { model.scanned($0) }
                    .clipShape(.rect(cornerRadius: 16))
                    .overlay { RoundedRectangle(cornerRadius: 16).strokeBorder(.white.opacity(0.5)) }
                    .accessibilityLabel("Camera")
                    .accessibilityHint("Point it at the code on your computer")
            case false?:
                ContentUnavailableView {
                    Label("The camera is off for Agetor", systemImage: "camera")
                } description: {
                    Text("Allow it in Settings to scan the code that your computer shows.")
                } actions: {
                    Button("Open Settings") { if let url = URL(string: UIApplication.openSettingsURLString) { openURL(url) } }
                }
            case nil: ProgressView().frame(maxHeight: .infinity)
            }
            if let hint = model.hint {
                Label(hint, systemImage: "exclamationmark.triangle").font(.callout).foregroundStyle(.red)
            }
            Text("On your computer, choose Pair a Phone in the Agetor menu, which is in the menu bar of a Mac and in the system tray on Windows and Linux. Point the camera at the code.")
                .font(.callout)
                .foregroundStyle(.secondary)
                .multilineTextAlignment(.center)
        }
        .padding()
        .task {
            #if DEBUG
                // A simulator has no camera.
                if let code = Seam.pairingCode { return model.scanned(code) }
            #endif
            isAllowed = await AVCaptureDevice.requestAccess(for: .video)
        }
        .onChange(of: model.hint) { if let hint = model.hint { UIAccessibility.post(notification: .announcement, argument: hint) } }
    }
}

private struct Naming: View {
    @Bindable var model: PairingModel

    var body: some View {
        Form {
            Section {
                LabeledContent("Computer", value: model.macName)
            } footer: {
                Text("Check that this is the computer in front of you.")
            }
            Section {
                TextField("Name", text: $model.name).submitLabel(.done).onSubmit { model.pair() }
            } header: {
                Text("What to call this phone")
            } footer: {
                Text("Your computer shows this name in its list of phones and in its activity log.")
            }
            Section {
                Button("Pair with \(model.macName)") { model.pair() }.disabled(!model.canPair)
            } footer: {
                Text("Face ID or Touch ID comes next: this phone approves with it from now on.")
            }
        }
    }
}

private struct Code: View {
    let code: String
    let until: Date

    var body: some View {
        VStack(spacing: 20) {
            Text("Type these digits on your computer").font(.headline)
            Text(code.count == 6 ? "\(code.prefix(3)) \(code.suffix(3))" : code)
                .font(.system(size: 54, weight: .bold, design: .rounded).monospacedDigit())
                .minimumScaleFactor(0.5)
                .lineLimit(1)
                .accessibilityLabel(code.map(String.init).joined(separator: " "))
            HStack(spacing: 4) {
                Text("Time left")
                Text(timerInterval: Date.now...max(until, .now), countsDown: true).monospacedDigit()
            }
            .foregroundStyle(.secondary)
            Text("Only type them if your computer asks for them right now.").font(.footnote).foregroundStyle(.secondary).multilineTextAlignment(.center)
        }
        .padding()
    }
}
