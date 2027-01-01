import AgetorFeatures
import AgetorModels
import SwiftUI

/// The tabs that are open, and what else can be: an address, a new tab, a device of the computer.
struct LiveTabs: View {
    let model: LiveModel
    @State private var address = ""
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            CardRows {
                Section {
                    TextField("Address", text: $address)
                        .keyboardType(.URL)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .submitLabel(.go)
                        .onSubmit {
                            model.go(to: address)
                            dismiss()
                        }
                }
                Section("Open") {
                    ForEach(model.tabs, id: \.id) { row($0) }
                    Button("New tab", systemImage: "plus") {
                        model.newTab()
                        dismiss()
                    }
                }
                devices
            }
            .navigationTitle("Tabs")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } } }
        }
        .presentationDetents([.medium, .large])
        .onAppear {
            address = model.tab?.address ?? ""
            model.findDevices()
        }
        // It may have been unlocked from here.
        .onChange(of: model.isLocked) { if model.systems == nil { model.findDevices() } }
    }

    private func row(_ tab: LiveTab) -> some View {
        HStack {
            Button {
                model.select(tab.id)
                dismiss()
            } label: {
                Label {
                    VStack(alignment: .leading, spacing: 2) {
                        Text(tab.title.isEmpty ? "New tab" : tab.title.oneLine).lineLimit(1)
                        Text([tab.detail, tab.agents ? "opened by an agent" : ""].filter { !$0.isEmpty }.joined(separator: " · "))
                            .font(.caption).foregroundStyle(.secondary).lineLimit(2).truncationMode(.head).multilineTextAlignment(.leading)
                    }
                    .foregroundStyle(Color.primary)
                } icon: {
                    Image(systemName: tab.icon)
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .contentShape(.rect)
            }
            .accessibilityAddTraits(tab.id == model.shown ? .isSelected : [])
            if tab.id == model.shown { Image(systemName: "checkmark").foregroundStyle(.tint).accessibilityHidden(true) }
            Button("Close \(tab.title.oneLine)", systemImage: "xmark") { model.close(tab: tab.id) }
                .labelStyle(.iconOnly)
                .foregroundStyle(.secondary)
        }
        // Each of the two is a button of its own in the row.
        .buttonStyle(.borderless)
    }

    @ViewBuilder private var devices: some View {
        if let systems = model.systems {
            ForEach(systems, id: \.platform) { system in
                Section(system.platform == .ios ? "iPhone and iPad simulators" : "Android emulators") {
                    if let missing = system.missing {
                        Text(missing.visible).font(.callout).foregroundStyle(.secondary)
                    } else if system.devices.isEmpty {
                        Text("There are none on your computer.").font(.callout).foregroundStyle(.secondary)
                    }
                    ForEach(system.devices, id: \.id) { device in
                        Button {
                            model.act(.device(device: device.id, fresh: false))
                            dismiss()
                        } label: {
                            LabeledContent(device.name.oneLine, value: device.running ? "\(device.os.oneLine) · runs" : device.os.oneLine)
                        }
                        .foregroundStyle(Color.primary)
                        .contextMenu {
                            Button("Open a fresh one", systemImage: "sparkles") {
                                model.act(.device(device: device.id, fresh: true))
                                dismiss()
                            }
                        }
                    }
                }
            }
        } else if !model.isLocked {
            Section("Devices") { ProgressView().frame(maxWidth: .infinity) }
        }
    }
}

/// What a page waits for. Its words are the page's, and nothing here speaks for them.
struct LiveQuestions: ViewModifier {
    let model: LiveModel
    @State private var text = ""

    private var choice: (ask: LiveAsk, options: [LiveOption])? {
        // They wait for the unlock window, as every answer does.
        if !model.isLocked, let ask = model.ask, case .choose(_, let options) = ask { (ask, options) } else { nil }
    }

    private var title: String {
        switch model.ask {
        case .files: "The page asks for a file"
        case .dialog(_, .beforeunload, _, _): "Leave the page?"
        default: "The page says"
        }
    }

    /// Every other question.
    private var question: LiveAsk? { model.isLocked || choice != nil ? nil : model.ask }

    func body(content: Content) -> some View {
        content
            // Pulling it down is a no.
            .sheet(isPresented: Binding { choice != nil } set: { if !$0, let choice { model.answer(choice.ask, accept: false) } }) { if let choice { choices(choice.ask, choice.options) } }
            .darkens(while: question != nil)
            .alert(title, isPresented: Binding { question != nil } set: { _ in }, presenting: question) { ask in
                switch ask {
                case .dialog(_, let type, _, _):
                    if type == .prompt { TextField("Answer", text: $text) }
                    if type != .alert { Button(type == .beforeunload ? "Stay" : "Cancel", role: .cancel) { model.answer(ask, accept: false) } }
                    Button(type == .beforeunload ? "Leave" : "OK") { model.answer(ask, accept: true, text: type == .prompt ? text : nil) }
                default: Button("OK", role: .cancel) { model.answer(ask, accept: false) }
                }
            } message: { ask in
                switch ask {
                case .dialog(_, .beforeunload, _, _): Text("What you entered there may be lost.")
                case .dialog(_, _, let message, _): Text(message.visible)
                default: Text("Files are chosen on your computer.")
                }
            }
            .onChange(of: model.ask) { if case .dialog(_, _, _, let value) = model.ask { text = value } }
    }

    private func choices(_ ask: LiveAsk, _ options: [LiveOption]) -> some View {
        NavigationStack {
            List(Array(options.enumerated()), id: \.offset) { index, option in
                Button { model.answer(ask, accept: true, choice: index) } label: {
                    HStack {
                        VStack(alignment: .leading) {
                            Text(option.label.oneLine)
                            if let group = option.group { Text(group.oneLine).font(.caption).foregroundStyle(.secondary) }
                        }
                        Spacer()
                        if option.selected { Image(systemName: "checkmark").foregroundStyle(.tint) }
                    }
                }
                .foregroundStyle(Color.primary)
                .disabled(option.disabled)
                .listRowBackground(Color.card)
                .listRowSeparatorTint(.hairline)
            }
            .formLook()
            .navigationTitle("Choose")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .cancellationAction) { Button("Cancel") { model.answer(ask, accept: false) } } }
        }
        .presentationDetents([.medium, .large])
    }
}
