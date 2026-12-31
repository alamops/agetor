import AgetorCrypto
import AgetorFeatures
import AgetorModels
import AgetorSession
import AgetorStore
import SwiftUI

/// The paired Macs, the lock, and the versions that a question about a problem needs.
struct SettingsView: View {
    let app: AppModel
    @State private var isPairing = false
    @State private var leaving: MacRecord?
    @State private var addressVersion: Int64?

    var body: some View {
        CardRows {
            if app.isDemo {
                Section {
                    AsyncButton { await app.leaveDemo() } label: { Label("Leave the demo", systemImage: "theatermasks") }
                } footer: {
                    Text("Nothing in the demo is real.")
                }
            }
            Section("Computers") {
                ForEach(app.macs) { mac in
                    MacRow(record: mac, app: app)
                        .swipeActions { Button("Forget", role: .destructive) { leaving = mac } }
                        .contextMenu { Button("Forget this computer", systemImage: "trash", role: .destructive) { leaving = mac } }
                }
                Button("Pair a computer", systemImage: "plus") { isPairing = true }
            }
            if let mac = app.mac, !app.isDemo {
                Section {
                    LabeledContent("This phone can", value: mac.record.level.words)
                    if app.canApprove(with: mac.record) {
                        LabeledContent("Approving", value: "Ready")
                    } else {
                        Label("Pair again to approve from this phone. Its faces or fingers changed.", systemImage: "exclamationmark.triangle").font(.callout)
                    }
                    Button("Forget this computer", role: .destructive) { leaving = mac.record }
                } header: {
                    Text(mac.record.name)
                } footer: {
                    Text("To change what this phone can do, pair it again and choose another level on your computer.")
                }
            }
            Section {
                Toggle("Lock the app", isOn: Binding(get: { app.locksItself }, set: { on in Task { await app.setLock(on) } }))
                    .disabled(!app.canLock && !app.locksItself)
            } footer: {
                Text("Asks for Face ID or Touch ID when you open Agetor, and after more than a minute away. A passcode doesn't open it.")
            }
            Section {
                Toggle("Show the orchestrator's tool calls", isOn: Binding(get: { app.showsToolCalls }, set: { on in Task { await app.setShowsToolCalls(on) } }))
            } footer: {
                Text("What it looks up and does, call by call, in the chat of a project. Its questions, plans and files always show.")
            }
            if let dictation = app.dictation, dictation.isAvailable { DictationSettings(dictation: dictation) }
            Section {
                Toggle("Show the orchestrator's tool calls", isOn: Binding(get: { app.showsToolCalls }, set: { on in Task { await app.setShowsToolCalls(on) } }))
            } footer: {
                Text("What it looks up and does, call by call, in the chat of a project. Its questions, plans and files always show.")
            }
            if let notifications = app.notifications, notifications.permission != nil {
                Section {
                    if notifications.permission == .allowed {
                        LabeledContent("Notifications", value: "On")
                    } else {
                        NotificationSwitch(notifications: notifications)
                    }
                }
            }
            Section("Versions") {
                LabeledContent("App", value: app.services.version)
                LabeledContent("Protocol", value: "\(ProtocolConstants.version)")
                LabeledContent("Addresses", value: addressVersion.map { "\($0)" } ?? "None yet")
            }
        }
        .navigationTitle("Settings")
        .navigationBarTitleDisplayMode(.inline)
        .sheet(isPresented: $isPairing) { PairingView(app: app) }
        .darkens(while: leaving != nil)
        .confirmationDialog(
            "Forget \(leaving?.name ?? "this computer")?", isPresented: Binding(get: { leaving != nil }, set: { if !$0 { leaving = nil } }), titleVisibility: .visible,
            presenting: leaving
        ) { mac in
            Button("Forget", role: .destructive) { Task { await app.forget(mac.id) } }
        } message: { _ in
            Text("Its keys and everything read from it are deleted from this phone. To use it again, pair it again.")
        }
        .task { addressVersion = await app.services.addresses.signed?.version }
    }
}

private struct DictationSettings: View {
    let dictation: Dictation

    private func name(_ language: String) -> String { Locale.current.localizedString(forIdentifier: language) ?? language }

    var body: some View {
        Section {
            Picker("Dictation", selection: Binding { dictation.chosen } set: { language in Task { await dictation.choose(language) } }) {
                Text(dictation.automatic.map { "Automatic, \(name($0))" } ?? "Automatic").tag(String?.none)
                ForEach(dictation.languages.map { (id: $0, name: name($0)) }.sorted { $0.name.localizedCompare($1.name) == .orderedAscending }, id: \.id) { language in
                    Text(language.name).tag(String?.some(language.id))
                }
            }
            .pickerStyle(.navigationLink)
        } footer: {
            Text("The language that you speak when you tap a microphone. This phone writes it down itself. The sound doesn't leave it and isn't kept.")
        }
    }
}

private struct MacRow: View {
    let record: MacRecord
    let app: AppModel

    private var state: String {
        if let mac = app.mac, mac.id == record.id { return mac.badge }
        return "Last seen \(record.lastSeen.formatted(.relative(presentation: .named)))"
    }

    var body: some View {
        AsyncButton { await app.select(record.id) } label: {
            HStack(spacing: 12) {
                Tile(icon: "desktopcomputer", tone: app.mac?.id == record.id ? .accent : .quiet, base: 36)
                VStack(alignment: .leading, spacing: 2) {
                    Text(record.name.visible).foregroundStyle(Color.primary)
                    Text(state).font(.caption).foregroundStyle(.secondary)
                }
                Spacer()
                if app.mac?.id == record.id { Image(systemName: "checkmark").accessibilityLabel("On screen") }
            }
        }
    }
}

extension RemoteLevel {
    /// After "This phone can".
    var words: String {
        switch self {
        case .observe: "watch"
        case .respond: "watch and answer"
        case .operate: "watch, answer and manage tasks"
        case .configure: "do everything, and use a terminal"
        }
    }
}
