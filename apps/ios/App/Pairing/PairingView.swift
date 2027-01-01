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
                .background { Sky() }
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
            VStack(spacing: 22) {
                Emblem(works: 2).frame(width: 190)
                Text("Connecting to your computer").font(.headline)
            }
        case .code(let code): Code(code: code, until: model.expiresAt)
        case .failed(let text):
            ContentUnavailableView {
                Label("Not paired", systemImage: "xmark.circle")
            } description: {
                Text(text)
            } actions: {
                Button("Scan a new code") { model.again() }.buttonStyle(.main)
            }
        case .done(let mac):
            ContentUnavailableView {
                VStack(spacing: 20) {
                    Orbit().frame(width: 170).overlay { Drawn(icon: "checkmark") }
                    Text("Paired").font(.place)
                }
            } description: {
                Text("This phone can now \(mac.level.words). To change that, pair it again and choose another level on your computer.")
            } actions: {
                AsyncButton {
                    await app.paired(mac)
                    dismiss()
                } label: {
                    Text("Go to the inbox")
                }
                .buttonStyle(.main)
            }
        }
    }
}

/// A sign that springs up when something went well.
private struct Drawn: View {
    let icon: String
    @State private var isThere = false
    @Environment(\.isLively) private var isLively

    var body: some View {
        Image(systemName: icon)
            .font(.system(size: 52, weight: .bold))
            .foregroundStyle(Color.good)
            .scaleEffect(isThere || !isLively ? 1 : 0.3)
            .opacity(isThere ? 1 : 0)
            .onAppear { withAnimation(.spring(duration: 0.6, bounce: 0.5)) { isThere = true } }
            .sensoryFeedback(.success, trigger: isThere)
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
                    .clipShape(.rect(cornerRadius: 28, style: .continuous))
                    .overlay { Finder() }
                    .accessibilityLabel("Camera")
                    .accessibilityHint("Point it at the code on your computer")
            case false?:
                ContentUnavailableView {
                    Label("The camera is off for Agetor", systemImage: "camera")
                } description: {
                    Text("Allow it in Settings to scan the code that your computer shows.")
                } actions: {
                    Button("Open Settings") { if let url = URL(string: UIApplication.openSettingsURLString) { openURL(url) } }.buttonStyle(.main)
                }
            case nil: ProgressView().frame(maxHeight: .infinity)
            }
            if let hint = model.hint {
                Label(hint, systemImage: "exclamationmark.triangle").font(.callout).foregroundStyle(Color.bad)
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

/// Where to hold the code, with a light that looks for it.
private struct Finder: View {
    @Environment(\.isLively) private var isLively

    var body: some View {
        TimelineView(.animation(minimumInterval: 1 / 30, paused: !isLively)) { context in
            Canvas { canvas, size in
                let side = min(size.width, size.height) * 0.68
                let frame = CGRect(x: (size.width - side) / 2, y: (size.height - side) / 2, width: side, height: side)
                let arm = side * 0.16
                var corners = Path()
                for corner in [CGPoint(x: frame.minX, y: frame.minY), CGPoint(x: frame.maxX, y: frame.minY), CGPoint(x: frame.maxX, y: frame.maxY), CGPoint(x: frame.minX, y: frame.maxY)] {
                    let across = corner.x < frame.midX ? arm : -arm
                    let down = corner.y < frame.midY ? arm : -arm
                    corners.move(to: CGPoint(x: corner.x + across, y: corner.y))
                    corners.addQuadCurve(to: CGPoint(x: corner.x, y: corner.y + down), control: corner)
                }
                canvas.stroke(corners, with: .color(.white), style: StrokeStyle(lineWidth: 4, lineCap: .round))
                if isLively {
                    let turn = 0.5 - 0.5 * cos(context.date.timeIntervalSinceReferenceDate.truncatingRemainder(dividingBy: 86_400) * 1.6)
                    let line = CGRect(x: frame.minX, y: frame.minY + side * turn, width: side, height: 2)
                    let light = Tone.works.light
                    canvas.fill(Path(line), with: .linearGradient(Gradient(colors: [light.opacity(0), light, light.opacity(0)]), startPoint: CGPoint(x: line.minX, y: 0), endPoint: CGPoint(x: line.maxX, y: 0)))
                }
            }
        }
        .allowsHitTesting(false)
        .accessibilityHidden(true)
    }
}

private struct Naming: View {
    @Bindable var model: PairingModel

    var body: some View {
        CardForm {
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
    @State private var start = Date.now

    var body: some View {
        VStack(spacing: 24) {
            Text("Type these digits on your computer").font(.place).multilineTextAlignment(.center)
            HStack(spacing: 7) {
                ForEach(Array(code.enumerated()), id: \.offset) { item in
                    Text(String(item.element))
                        .font(.system(size: 40, weight: .bold).width(.expanded).monospacedDigit())
                        .minimumScaleFactor(0.5)
                        .lineLimit(1)
                        .frame(maxWidth: 58, minHeight: 72)
                        .card(.accent, radius: 16)
                        .padding(.leading, item.offset == 3 && code.count == 6 ? 9 : 0)
                        .enters(item.offset, since: start)
                }
            }
            .accessibilityElement(children: .ignore)
            .accessibilityLabel(code.map(String.init).joined(separator: " "))
            .accessibilityAddTraits(.isStaticText)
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
