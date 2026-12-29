import AgetorFeatures
import AgetorModels
import SwiftUI

/// The projects of the Mac, with the chat of each one's orchestrator.
struct ProjectsView: View {
    let place: Place

    private var projects: [Project] {
        place.mac.projects.filter { $0.archivedAt == nil }.sorted { $0.name.localizedStandardCompare($1.name) == .orderedAscending }
    }

    var body: some View {
        List {
            ForEach(projects) { project in
                Section {
                    ProjectRows(project: project, place: place)
                } header: {
                    Text(project.name.visible)
                }
            }
        }
        .listStyle(.insetGrouped)
        .overlay {
            if projects.isEmpty {
                NothingToShow(mac: place.mac) {
                    ContentUnavailableView("No projects yet", systemImage: "folder", description: Text("Create one in Agetor on your Mac."))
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
        LabeledContent("Tasks", value: running > 0 ? "\(tasks.count), \(running) running" : "\(tasks.count)")
        if !project.leadOff, let lead = mac.tasks.values.first(where: { $0.crewLeadOf == project.id }) {
            Button("Chat with the orchestrator", systemImage: "bubble.left.and.bubble.right") { place.task = lead.id }
        }
        if project.pausedAt != nil {
            Label("Stopped. Go on from your Mac.", systemImage: "pause.circle").font(.subheadline).foregroundStyle(.secondary)
        } else if running > 0 || !project.leadOff {
            AsyncButton(role: .destructive) {
                do throws(Problem) {
                    try await mac.stop(project: project)
                    problem = nil
                } catch { problem = error }
            } label: {
                Label("Stop everything in it", systemImage: "stop.circle")
            }
            .disabled(!mac.isConnected || !mac.may(.respond))
        }
        ProblemText(problem: problem)
    }
}
