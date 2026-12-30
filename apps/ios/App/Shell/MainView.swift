import AgetorFeatures
import AgetorModels
import AgetorStore
import SwiftUI

/// One layout for every window: a list, and the task beside it where there is room, or on top of it where there isn't.
struct MainView: View {
    let app: AppModel
    @Bindable var place: Place
    @Binding var showsSettings: Bool
    @State private var isPairing = false
    @Environment(\.horizontalSizeClass) private var width

    var body: some View {
        NavigationSplitView(preferredCompactColumn: $place.column) {
            ZStack { list }
                .bar(.top) { if app.isDemo { DemoBanner(app: app) } }
                .bar(.bottom) { if !place.isFiltering { Dock(tab: $place.tab, asks: place.mac.inbox.needsYou.count) } }
                .background { Sky(asks: !place.mac.inbox.needsYou.isEmpty) }
                // A keyboard comes over it, but not over what the user filters.
                .ignoresSafeArea(place.isFiltering ? [] : .keyboard, edges: .bottom)
            .navigationTitle(place.mac.record.name)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { toolbar }
            .navigationSplitViewColumnWidth(min: 300, ideal: 360, max: 480)
        } detail: {
            detail
        }
        .environment(\.isWide, width == .regular)
        .sheet(item: $place.sheet) { DecisionSheet(item: $0).id($0.id).endsDictation() }
        .sheet(item: $place.panel) { panel in
            // A panel that opens while another one closes would take over its rows, and what these show is not in its form.
            PanelView(place: place, panel: panel).id(panel).endsDictation()
        }
        .fullScreenCover(item: $place.live) { LiveScreen(model: $0).endsDictation() }
        .fullScreenCover(item: $place.terminal) { TerminalScreenView(model: $0).endsDictation() }
        .sheet(isPresented: $showsSettings) {
            NavigationStack {
                SettingsView(app: app).toolbar { ToolbarItem(placement: .confirmationAction) { Button("Done") { showsSettings = false } } }
            }
            .darkened()
            .showsNotice(of: app)
            .endsDictation()
        }
        .sheet(isPresented: $isPairing) { PairingView(app: app).endsDictation() }
        .onChange(of: app.destination, initial: true) { arrive() }
    }

    /// Goes where the tapped notification leads.
    private func arrive() {
        guard let destination = app.destination, destination.mac == place.mac.id else { return }
        app.destination = nil
        // A decision or a form that is open stays: the user may have seen or written half of it.
        guard place.sheet == nil, place.panel == nil else { return }
        isPairing = false
        place.live = nil
        place.terminal = nil
        showsSettings = destination.task == nil
        if let task = destination.task {
            place.tab = .inbox
            place.task = task
            place.steps = []
        }
    }

    @ViewBuilder private var list: some View {
        switch place.tab {
        case .inbox: InboxView(app: app, place: place).transition(.opacity)
        case .board: BoardView(place: place).transition(.opacity)
        case .projects: ProjectsView(place: place).transition(.opacity)
        }
    }

    @ViewBuilder private var detail: some View {
        if let task = place.task {
            NavigationStack(path: $place.steps) {
                TaskScreen(place: place, id: task)
                    .navigationDestination(for: String.self) { TaskScreen(place: place, id: $0) }
            }
            .id(task)
        } else {
            ContentUnavailableView("Choose a task", systemImage: "checklist", description: Text("Its history and what it needs show here."))
        }
    }

    /// A task made while the board shows one project is for that project.
    private var newTasksProject: Project.ID? { place.tab == .board ? place.shownProject.flatMap { place.mac.takesTasks($0) ? $0.id : nil } : nil }

    @ToolbarContentBuilder private var toolbar: some ToolbarContent {
        ToolbarItem(placement: .principal) {
            Menu {
                ForEach(app.macs) { mac in
                    Button { Task { await app.select(mac.id) } } label: {
                        if mac.id == place.mac.id { Label(mac.name, systemImage: "checkmark") } else { Text(mac.name) }
                    }
                }
                Divider()
                Button("Pair another computer", systemImage: "plus") { isPairing = true }
            } label: {
                VStack(spacing: 0) {
                    HStack(spacing: 4) {
                        Text(place.mac.record.name).font(.headline).lineLimit(1)
                        Image(systemName: "chevron.down").font(.caption2.weight(.bold)).foregroundStyle(.secondary)
                    }
                    ConnectionBadge(mac: place.mac)
                }
                .foregroundStyle(Color.primary)
                // The bar doesn't shorten a long name by itself.
                .frame(maxWidth: 200)
            }
            .accessibilityLabel("\(place.mac.record.name), \(place.mac.badge)")
            .accessibilityHint("Switches to another computer")
        }
        ToolbarItemGroup(placement: .topBarTrailing) {
            if place.canMakeTasks || place.canMakeProjects {
                Menu("New", systemImage: "plus") {
                    if place.canMakeTasks { Button("New task", systemImage: "square.and.pencil") { place.panel = .task(TaskForm(on: place.mac, project: newTasksProject)) } }
                    if place.canMakeProjects { Button("New project", systemImage: "folder.badge.plus") { place.panel = .project(ProjectForm(nil, on: place.mac)) } }
                }
                .disabled(!place.mac.isConnected)
            }
            Button("Settings", systemImage: "gearshape") { showsSettings = true }
        }
    }
}

private struct DemoBanner: View {
    let app: AppModel

    var body: some View {
        ViewThatFits(in: .horizontal) {
            HStack {
                words
                Spacer()
                leave
            }
            VStack(alignment: .leading) {
                words
                leave
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 9)
        .glass(in: .rect(cornerRadius: 18, style: .continuous))
        .padding(.horizontal, 16)
        .padding(.vertical, 6)
    }

    @ViewBuilder private var words: some View {
        Label("Demo", systemImage: "theatermasks.fill").font(.subheadline.weight(.semibold)).foregroundStyle(Color.asks)
        Text("Nothing here is real.").font(.subheadline).foregroundStyle(.secondary)
    }

    private var leave: some View { AsyncButton { await app.leaveDemo() } label: { Text("Leave") }.font(.subheadline.weight(.semibold)) }
}
