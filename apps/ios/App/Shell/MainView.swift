import AgetorFeatures
import AgetorStore
import SwiftUI

/// One layout for every window: a list, and the task beside it where there is room, or on top of it where there isn't.
struct MainView: View {
    let app: AppModel
    @Bindable var place: Place
    @State private var showsSettings = false
    @State private var isPairing = false

    var body: some View {
        NavigationSplitView(preferredCompactColumn: $place.column) {
            VStack(spacing: 0) {
                if app.isDemo { DemoBanner(app: app) }
                Picker("List", selection: $place.tab) {
                    ForEach(Place.Tab.allCases) { Text($0.rawValue).tag($0) }
                }
                .pickerStyle(.segmented)
                .padding(.horizontal)
                .padding(.vertical, 8)
                list
            }
            .navigationTitle(place.mac.record.name)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { toolbar }
            .navigationSplitViewColumnWidth(min: 300, ideal: 360, max: 480)
        } detail: {
            detail
        }
        .sheet(item: $place.sheet) { DecisionSheet(item: $0) }
        .sheet(isPresented: $showsSettings) {
            NavigationStack {
                SettingsView(app: app).toolbar { ToolbarItem(placement: .confirmationAction) { Button("Done") { showsSettings = false } } }
            }
        }
        .sheet(isPresented: $isPairing) { PairingView(app: app) }
    }

    @ViewBuilder private var list: some View {
        switch place.tab {
        case .inbox: InboxView(place: place)
        case .board: BoardView(place: place)
        case .projects: ProjectsView(place: place)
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

    @ToolbarContentBuilder private var toolbar: some ToolbarContent {
        ToolbarItem(placement: .principal) {
            Menu {
                ForEach(app.macs) { mac in
                    Button { Task { await app.select(mac.id) } } label: {
                        if mac.id == place.mac.id { Label(mac.name, systemImage: "checkmark") } else { Text(mac.name) }
                    }
                }
                Divider()
                Button("Pair another Mac", systemImage: "plus") { isPairing = true }
            } label: {
                VStack(spacing: 0) {
                    HStack(spacing: 4) {
                        Text(place.mac.record.name).font(.headline).lineLimit(1)
                        Image(systemName: "chevron.down").font(.caption2.weight(.bold)).foregroundStyle(.secondary)
                    }
                    ConnectionBadge(mac: place.mac)
                }
                .foregroundStyle(Color.primary)
            }
            .accessibilityLabel("\(place.mac.record.name), \(place.mac.badge)")
            .accessibilityHint("Switches to another Mac")
        }
        ToolbarItem(placement: .topBarTrailing) {
            Button("Settings", systemImage: "gearshape") { showsSettings = true }
        }
    }
}

private struct DemoBanner: View {
    let app: AppModel

    var body: some View {
        HStack {
            Label("Demo", systemImage: "theatermasks").font(.subheadline.weight(.semibold))
            Text("Nothing here is real.").font(.subheadline).foregroundStyle(.secondary)
            Spacer()
            AsyncButton { await app.leaveDemo() } label: { Text("Leave") }.font(.subheadline)
        }
        .padding(.horizontal)
        .padding(.vertical, 8)
        .background(.yellow.opacity(0.2))
    }
}
