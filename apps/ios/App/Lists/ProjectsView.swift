import AgetorFeatures
import AgetorModels
import SwiftUI

/// The projects of the Mac, with the chat of each one's orchestrator, and what is set up beside them.
struct ProjectsView: View {
    let place: Place

    var body: some View {
        List {
            ForEach(place.projects) { project in
                Section {
                    ProjectRows(project: project, place: place)
                } header: {
                    Text(project.name.visible)
                }
            }
            if place.canSetUp {
                Section("Set up") {
                    Button("Pipelines", systemImage: "point.3.connected.trianglepath.dotted") { place.panel = .pipelines }
                    Button("Agents", systemImage: "person.2") { place.panel = .agents }
                    Button("Coding agents", systemImage: "cpu") { place.panel = .accounts }
                }
                .disabled(!place.mac.isConnected)
            }
        }
        .listStyle(.insetGrouped)
        .overlay {
            if place.projects.isEmpty, !place.canSetUp {
                NothingToShow(mac: place.mac) {
                    ContentUnavailableView("No projects yet", systemImage: "folder", description: Text("Create one in Agetor on your computer."))
                }
            }
        }
        .refreshable { await place.mac.refresh() }
    }
}

private struct ProjectRows: View {
    let project: Project
    let place: Place
    @State private var problem: Problem?

    var body: some View {
        let mac = place.mac
        let tasks = mac.tasks.values.filter { $0.crewId == project.id && $0.isOnBoard }
        let running = tasks.count { $0.column == .running }
        Button { place.showTasks(of: project) } label: {
            HStack {
                LabeledContent("Tasks", value: running > 0 ? "\(tasks.count), \(running) running" : "\(tasks.count)")
                Image(systemName: "chevron.right").font(.footnote.weight(.semibold)).foregroundStyle(.tertiary).accessibilityHidden(true)
            }
        }
        .tint(.primary)
        .accessibilityHint("Shows them on the board")
        if !project.leadOff { chat }
        if place.canMakeTasks, mac.takesTasks(project) {
            Button("New task", systemImage: "square.and.pencil") { place.panel = .task(TaskForm(on: mac, project: project.id)) }.disabled(!mac.isConnected)
        }
        if place.canUseTerminals {
            Button("Terminal", systemImage: "terminal") { place.terminal = TerminalModel(.crew(id: project.id), on: mac) }.disabled(!mac.isConnected)
        }
        if project.outside > 0 {
            Button("^[\(project.outside) text](inflect: true) from outside", systemImage: "envelope.badge.shield.half.filled") { place.panel = .outside(ProjectForm(project.id, on: mac)) }
                .disabled(!mac.isConnected)
        }
        if mac.offers("PATCH /crews/:id") {
            Button("Settings of the project", systemImage: "slider.horizontal.3") { place.panel = .project(ProjectForm(project.id, on: mac)) }.disabled(!mac.isConnected)
        }
        if project.pausedAt != nil {
            Label("Stopped. Write to the orchestrator to go on.", systemImage: "pause.circle").font(.subheadline).foregroundStyle(.secondary)
        } else if running > 0 || !project.leadOff {
            AsyncButton(role: .destructive) { await attempt { () throws(Problem) in try await mac.stop(project: project) } } label: {
                Label("Stop everything in it", systemImage: "stop.circle")
            }
            .disabled(!mac.isConnected || !mac.may(.respond))
        }
        ProblemText(problem: problem)
    }

    @ViewBuilder private var chat: some View {
        let mac = place.mac
        if let lead = mac.lead(of: project.id) {
            Button("Chat with the orchestrator", systemImage: "bubble.left.and.bubble.right") { place.task = lead.id }
        } else if mac.offers("POST /crews/:id/lead") {
            AsyncButton { await attempt { () throws(Problem) in place.task = try await mac.openLead(of: project.id) } } label: {
                Label("Chat with the orchestrator", systemImage: "bubble.left.and.bubble.right")
            }
            .disabled(!mac.isConnected)
        }
    }

    private func attempt(_ work: @MainActor () async throws(Problem) -> Void) async {
        do throws(Problem) {
            try await work()
            problem = nil
        } catch { problem = error.text == nil ? nil : error }
    }
}
