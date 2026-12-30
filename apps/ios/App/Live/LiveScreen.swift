import AgetorFeatures
import AgetorModels
import SwiftUI

/// The browser and the devices of a task, to look at and to use (docs/architecture/live-view.md).
struct LiveScreen: View {
    @Bindable var model: LiveModel
    @State private var showsTabs = false
    @Environment(\.dismiss) private var dismiss
    @Environment(\.displayScale) private var displayScale

    var body: some View {
        NavigationStack {
            ZStack(alignment: .bottom) {
                VStack(spacing: 0) {
                    content
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                        .onGeometryChange(for: CGSize.self) { $0.size } action: { model.resize(to: $0, scale: displayScale) }
                        .overlay(alignment: .top) { if model.phase == .open, model.isLocked { locked } }
                        .overlay(alignment: .bottom) { note }
                    Color.clear.frame(height: LiveBar.height)
                }
                // The page keeps its size when the keyboard comes, and only moves.
                .ignoresSafeArea(.keyboard)
                LiveBar(model: model, showsTabs: $showsTabs)
            }
            .background { Sky() }
            .navigationTitle("Browser")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { toolbar }
        }
        .sheet(isPresented: $showsTabs) { LiveTabs(model: model) }
        .modifier(LiveQuestions(model: model))
        .darkened()
        .onChange(of: model.note) { if let note = model.note { UIAccessibility.post(notification: .announcement, argument: note.visible) } }
        .onAppear { model.open() }
        .onDisappear { model.close() }
    }

    @ViewBuilder private var content: some View {
        switch model.phase {
        case .opening: Waiting(text: "Opening the browser on your computer…")
        case .over(let why):
            ContentUnavailableView {
                Label("Not open", systemImage: "macwindow")
            } description: {
                if let why { Text(why) }
            } actions: {
                Button("Open again") { model.open() }.buttonStyle(.main)
            }
        case .open:
            if let tab = model.tab {
                if let problem = tab.problem {
                    ContentUnavailableView("This tab shows nothing", systemImage: "exclamationmark.triangle", description: Text(problem.visible))
                } else {
                    LivePad(model: model, tab: tab, picture: model.picture, isWriting: model.isWriting)
                        // The screen of a phone has edges; a page goes on to the sides of this one.
                        .background(tab.device == nil ? Color.canvas : Color.inset)
                        .overlay { if model.picture == nil { ProgressView() } }
                }
            } else {
                ContentUnavailableView {
                    Label("Nothing is open", systemImage: "macwindow")
                } description: {
                    Text("Pages and devices that an agent opens for this task show here. You can open one yourself too.")
                } actions: {
                    Button("Open a page or a device") { showsTabs = true }.buttonStyle(.main)
                }
            }
        }
    }

    private var locked: some View {
        HStack {
            Label("You can look, and not touch.", systemImage: "lock.fill").font(.footnote.weight(.medium)).foregroundStyle(Color.asks)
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
            if let tab = model.tab {
                Button { showsTabs = true } label: {
                    VStack(spacing: 0) {
                        Text(tab.title.isEmpty ? "New tab" : tab.title.oneLine).font(.headline).lineLimit(1)
                        // The end of an address says whose it is.
                        Text(tab.detail).font(.caption2).foregroundStyle(.secondary).lineLimit(1).truncationMode(.head)
                    }
                    .foregroundStyle(Color.primary)
                    .frame(maxWidth: 220)
                }
                .accessibilityHint("Shows the tabs and the address")
            }
        }
        ToolbarItem(placement: .primaryAction) {
            if let tab = model.tab {
                Menu("Options of the tab", systemImage: "ellipsis.circle") {
                    if tab.device == nil {
                        Toggle("As wide as on a computer", systemImage: "arrow.left.and.right", isOn: Binding { model.isWide } set: { _ in model.toggleWide() })
                    }
                    Button("Close this tab", systemImage: "xmark.square", role: .destructive) { model.close(tab: tab.id) }
                }
            }
        }
    }
}

extension LiveTab {
    /// What it is, under its title.
    var detail: String {
        if let device { return device.os.oneLine }
        guard !address.isEmpty else { return accounts?.oneLine ?? "" }
        return [URL(string: address)?.host() ?? address, accounts].compactMap { $0?.oneLine }.filter { !$0.isEmpty }.joined(separator: " · ")
    }

    var icon: String { device == nil ? "globe" : device?.platform == .ios ? "iphone" : "candybarphone" }
}

/// Under the picture: the ways through a page or the buttons of a device, and over the keyboard the keys that it doesn't have.
struct LiveBar: View {
    static let height: CGFloat = 52
    let model: LiveModel
    @Binding var showsTabs: Bool

    var body: some View {
        HStack(spacing: 0) {
            if model.isWriting { keys } else { ways }
        }
        .labelStyle(.iconOnly)
        .imageScale(.large)
        .padding(.horizontal, 6)
        .frame(height: Self.height - 6)
        .frame(maxWidth: .infinity)
        .glass(in: Capsule())
        .padding(.horizontal, 10)
        .frame(height: Self.height)
        .animation(.snappy, value: model.isWriting)
        .disabled(model.phase != .open)
    }

    private func button(_ title: String, _ icon: String, _ action: @escaping @MainActor () -> Void) -> some View {
        Button(action: action) { Label(title, systemImage: icon).frame(maxWidth: .infinity, minHeight: 44).contentShape(.rect) }
    }

    @ViewBuilder private var ways: some View {
        if let device = model.tab?.device {
            ForEach(device.buttons, id: \.self) { name in
                switch name {
                case .home: button("Home", "house") { model.press(button: name) }
                case .back: button("Back", "chevron.backward") { model.press(button: name) }
                case .recents: button("Open apps", "square.stack") { model.press(button: name) }
                case .turn: button("Turn it", "rotate.right") { model.press(button: name) }
                }
            }
        } else {
            button("Back", "chevron.backward") { model.move(.back) }.disabled(model.tab?.canGoBack != true)
            button("Forward", "chevron.forward") { model.move(.forward) }.disabled(model.tab?.canGoForward != true)
            if model.tab?.loading == true {
                button("Stop loading", "xmark") { model.move(.stop) }
            } else {
                button("Load again", "arrow.clockwise") { model.move(.reload) }.disabled(model.tab == nil)
            }
        }
        button("Keyboard", "keyboard") { model.isWriting = true }.disabled(!model.canTouch)
        button("Tabs", "square.on.square") { showsTabs = true }
    }

    @ViewBuilder private var keys: some View {
        button("Escape", "escape") { model.press(.escape) }
        button("Tab key", "arrow.right.to.line") { model.press(.tab) }
        button("Left", "arrow.left") { model.press(.arrowLeft) }
        button("Up", "arrow.up") { model.press(.arrowUp) }
        button("Down", "arrow.down") { model.press(.arrowDown) }
        button("Right", "arrow.right") { model.press(.arrowRight) }
        PasteButton(payloadType: String.self) { texts in
            Task { @MainActor in model.type(texts.joined()) }
        }
        .buttonBorderShape(.capsule)
        .frame(maxWidth: .infinity)
        button("Hide the keyboard", "keyboard.chevron.compact.down") { model.isWriting = false }
    }
}
