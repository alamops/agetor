import AgetorFeatures
import AgetorModels
import SwiftUI

/// The terminals of a task or a project, to read and to type in (docs/architecture/phone-terminal.md).
struct TerminalScreenView: View {
    @Bindable var model: TerminalModel
    /// What was there when the user asked to select in it.
    @State private var copied: CopiedText?
    /// The terminal that is about to be closed, with what runs in it.
    @State private var closing: TerminalTab?
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            VStack(spacing: 0) {
                content
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                    .overlay(alignment: .top) { if model.phase == .open, model.isLocked { locked } }
                    .overlay(alignment: .bottom) { note }
                TerminalKeys(model: model)
            }
            .navigationTitle("Terminal")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { toolbar }
        }
        .sheet(item: $copied) { TerminalText(text: $0.text) }
        .confirmationDialog("Close it?", isPresented: Binding { closing != nil } set: { if !$0 { closing = nil } }, titleVisibility: .visible, presenting: closing) { tab in
            Button("Close \(tab.title.oneLine)", role: .destructive) { model.close(tab: tab.id) }
        } message: { _ in
            Text("What runs in it is stopped.")
        }
        .darkens(while: closing != nil)
        .darkened()
        .onAppear { model.open() }
        .onDisappear { model.close() }
    }

    @ViewBuilder private var content: some View {
        switch model.phase {
        case .opening: Waiting(text: "Opening a terminal on your computer…")
        case .over(let why):
            ContentUnavailableView {
                Label("Not open", systemImage: "terminal")
            } description: {
                if let why { Text(why) }
            } actions: {
                Button("Open again") { model.open() }.buttonStyle(.main)
            }
        case .open:
            // It is there from the start: the Mac waits for its size.
            TerminalPad(model: model, screen: model.screen, isWriting: model.isWriting)
                .overlay {
                    if model.isEmpty {
                        ContentUnavailableView {
                            Label("No terminal is open", systemImage: "terminal")
                        } actions: {
                            Button("New terminal") { model.newTerminal() }.buttonStyle(.main)
                        }
                        .background(Color(.systemBackground))
                    } else if model.screen == nil {
                        ProgressView()
                    }
                }
        }
    }

    private var locked: some View {
        HStack {
            Label("Locked. You can read, and not type.", systemImage: "lock.fill").font(.footnote.weight(.medium)).foregroundStyle(Color.asks)
            Spacer()
            Button("Unlock") { model.unlock() }.font(.footnote.weight(.semibold))
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 8)
        .glass(in: .rect(cornerRadius: 16, style: .continuous))
        .padding(8)
    }

    @ViewBuilder private var note: some View {
        if let note = model.note {
            Text(note.visible)
                .font(.footnote)
                .padding(.horizontal, 12)
                .padding(.vertical, 8)
                .glass(in: .rect(cornerRadius: 16, style: .continuous))
                .padding(8)
                .onTapGesture { model.note = nil }
                .task(id: note) {
                    try? await Task.sleep(for: .seconds(6))
                    if !Task.isCancelled { model.note = nil }
                }
        }
    }

    @ToolbarContentBuilder private var toolbar: some ToolbarContent {
        ToolbarItem(placement: .cancellationAction) { Button("Close", systemImage: "xmark") { dismiss() } }
        ToolbarItem(placement: .principal) {
            if model.phase == .open {
                Menu {
                    Picker("Terminals", selection: Binding { model.shown } set: { if let id = $0 { model.select(id) } }) {
                        ForEach(model.tabs, id: \.id) { Text($0.title.oneLine).tag(Optional($0.id)) }
                    }
                    if model.places.count > 1 {
                        Menu("New terminal in…", systemImage: "plus") {
                            ForEach(model.places, id: \.id) { place in Button(place.name.oneLine) { model.newTerminal(in: place.id) } }
                        }
                    } else {
                        Button("New terminal", systemImage: "plus") { model.newTerminal() }
                    }
                } label: {
                    VStack(spacing: 0) {
                        HStack(spacing: 4) {
                            Text(model.tab?.title.oneLine ?? "Terminal").font(.headline).lineLimit(1)
                            Image(systemName: "chevron.down").font(.caption2.weight(.bold)).foregroundStyle(.secondary)
                        }
                        if let folder = model.tab?.folder.split(whereSeparator: { "/\\".contains($0) }).last {
                            Text(String(folder).oneLine).font(.caption2).foregroundStyle(.secondary).lineLimit(1)
                        }
                    }
                    .foregroundStyle(Color.primary)
                    .frame(maxWidth: 220)
                }
                .accessibilityLabel("Terminals")
                .accessibilityValue(model.tab?.title.oneLine ?? "")
            }
        }
        ToolbarItem(placement: .primaryAction) {
            if let tab = model.tab {
                Menu("Options of the terminal", systemImage: "ellipsis.circle") {
                    Button("Select text…", systemImage: "text.cursor") { copied = model.screen.map { CopiedText(text: $0.text) } }.disabled(model.screen == nil)
                    Button("Close this terminal…", systemImage: "xmark.square", role: .destructive) { closing = tab }
                }
            }
        }
    }
}

/// The keys that the keyboard of a phone doesn't have.
private struct TerminalKeys: View {
    @Bindable var model: TerminalModel

    var body: some View {
        HStack(spacing: 0) {
            ScrollView(.horizontal) {
                HStack(spacing: 4) {
                    key("Escape", "esc") { model.press(.escape) }
                    key("Tab key", "tab") { model.press(.tab) }
                    held("Control", "ctrl", $model.ctrl)
                    key("Control C", "^C") { model.type("c", ctrl: true) }
                    arrow("Left", "arrow.left", .arrowLeft)
                    arrow("Up", "arrow.up", .arrowUp)
                    arrow("Down", "arrow.down", .arrowDown)
                    arrow("Right", "arrow.right", .arrowRight)
                    PasteButton(payloadType: String.self) { texts in
                        Task { @MainActor in model.paste(texts.joined()) }
                    }
                    .labelStyle(.iconOnly)
                    .buttonBorderShape(.capsule)
                    held("Option", "alt", $model.alt)
                    key("Home", "home") { model.press(.home) }
                    key("End", "end") { model.press(.end) }
                    key("Page up", "pgup") { model.press(.pageUp) }
                    key("Page down", "pgdn") { model.press(.pageDown) }
                    key("Delete forward", "del") { model.press(.delete) }
                }
                .padding(.leading, 12)
                .padding(.trailing, 6)
            }
            .scrollIndicators(.hidden)
            Divider().frame(height: 28)
            Button(model.isWriting ? "Hide the keyboard" : "Keyboard", systemImage: model.isWriting ? "keyboard.chevron.compact.down" : "keyboard") { model.isWriting.toggle() }
                .labelStyle(.iconOnly)
                .imageScale(.large)
                .frame(width: 52, height: 44)
        }
        .clipShape(.capsule)
        .frame(height: 48)
        .glass(in: Capsule())
        .padding(.horizontal, 8)
        .padding(.vertical, 3)
        .disabled(model.phase != .open || model.shown == nil)
    }

    private func key(_ name: String, _ text: String, _ action: @escaping @MainActor () -> Void) -> some View {
        Button(action: action) { cap { Text(text) } }.accessibilityLabel(name)
    }

    private func arrow(_ name: String, _ icon: String, _ key: TerminalKey) -> some View {
        Button { model.press(key) } label: { cap { Image(systemName: icon) } }.buttonRepeatBehavior(.enabled).accessibilityLabel(name)
    }

    /// Held down for the next key.
    private func held(_ name: String, _ text: String, _ isOn: Binding<Bool>) -> some View {
        Button { isOn.wrappedValue.toggle() } label: { cap(isOn.wrappedValue) { Text(text) } }
            .accessibilityLabel(name)
            .accessibilityHint("Counts for the next key")
            .accessibilityAddTraits(isOn.wrappedValue ? .isSelected : [])
    }

    private func cap(_ isOn: Bool = false, @ViewBuilder _ label: () -> some View) -> some View {
        label()
            .font(.system(size: 15, weight: .medium, design: .rounded))
            .foregroundStyle(isOn ? AnyShapeStyle(.white) : AnyShapeStyle(.primary))
            .frame(minWidth: 40, minHeight: 36)
            .background(isOn ? AnyShapeStyle(.steel) : AnyShapeStyle(.quaternary), in: .rect(cornerRadius: 10, style: .continuous))
            .animation(.snappy(duration: 0.2), value: isOn)
            .frame(minHeight: 44)
            .contentShape(.rect)
    }
}

private struct CopiedText: Identifiable {
    let id = UUID()
    let text: String
}

/// All that the terminal shows, as text in which a finger selects.
private struct TerminalText: View {
    let text: String
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            SelectableText(text: text)
                .navigationTitle("Select text")
                .navigationBarTitleDisplayMode(.inline)
                .toolbar {
                    ToolbarItem(placement: .cancellationAction) { Button("Copy all") { UIPasteboard.general.string = text } }
                    ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } }
                }
        }
    }
}

private struct SelectableText: UIViewRepresentable {
    let text: String

    func makeUIView(context: Context) -> UITextView {
        let view = UITextView()
        view.isEditable = false
        view.font = UIFontMetrics(forTextStyle: .footnote).scaledFont(for: .monospacedSystemFont(ofSize: 13, weight: .regular))
        view.adjustsFontForContentSizeCategory = true
        view.textContainerInset = UIEdgeInsets(top: 12, left: 8, bottom: 12, right: 8)
        view.text = text
        // The newest is at the end.
        Task { view.scrollRangeToVisible(NSRange(location: (text as NSString).length, length: 0)) }
        return view
    }

    func updateUIView(_ view: UITextView, context: Context) {}
}
