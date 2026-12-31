import AgetorFeatures
import AgetorModels
import SwiftUI

/// A task that waits for the user to start it.
struct StartCard: View {
    let model: TaskModel
    let place: Place

    var body: some View {
        if model.task?.crewQueuedAt != nil {
            CardFrame(title: "Waits in line", icon: "hourglass") {
                Text("Its project is at its limit of tasks at once. It starts by itself.").font(.callout)
                if model.canLeaveLine {
                    AsyncButton { await model.leaveLine() } label: { Text("Take it out of the line").frame(maxWidth: .infinity) }
                        .buttonStyle(.bordered)
                        .disabled(!model.mac.isConnected)
                }
            }
        } else if model.canRun {
            CardFrame(title: model.held == nil ? "Didn't run yet" : "Waits for your OK", icon: "play.circle") {
                if let why = model.task?.crewReason { AgentBox { Text(why.visible).font(.callout) } }
                if let held = model.held {
                    Text("It waits because \(held.visible).").font(.callout).foregroundStyle(.secondary)
                    Button { place.decide(.approval(Approval(.start, of: model.id))) } label: { Text("Read and run…").frame(maxWidth: .infinity) }
                        .buttonStyle(.borderedProminent)
                        .disabled(!model.mac.isConnected)
                } else {
                    AsyncButton { await model.run() } label: { Text("Run").frame(maxWidth: .infinity) }
                        .buttonStyle(.borderedProminent)
                        .disabled(!model.mac.isConnected)
                }
            }
        }
    }
}

/// Everything else that can be done with a whole task.
struct TaskMenu: View {
    let model: TaskModel
    let place: Place
    @Binding var showsDetails: Bool
    /// What is about to be lost, and takes a second yes.
    @State private var asks: Loss?

    private enum Loss: Identifiable {
        case archive, delete, restart
        var id: Self { self }

        var question: String {
            switch self {
            case .archive: "Archive it?"
            case .delete: "Delete it?"
            case .restart: "Start the pipeline from its first step?"
            }
        }

        var words: String {
            switch self {
            case .archive: "It stops, and what it changed and did not commit is lost. Its branch stays."
            case .delete: "It stops, and its history, its branch and its copy of the code are deleted. This can't be undone."
            case .restart: "What its steps did so far is forgotten. The changes in the code stay."
            }
        }

        var verb: String {
            switch self {
            case .archive: "Archive"
            case .delete: "Delete"
            case .restart: "Start again"
            }
        }
    }

    var body: some View {
        Menu {
            Button("Details", systemImage: "info.circle") { showsDetails = true }
            if place.mac.may(.operate) {
                Button("Browser and devices", systemImage: "macwindow") { place.live = LiveModel(task: model.id, on: place.mac) }.disabled(!place.mac.isConnected)
            }
            if place.canUseTerminals, let task = model.task, task.archivedAt == nil {
                // The orchestrator works in the folders of its project, and so do the terminals there.
                Button("Terminal", systemImage: "terminal") { place.terminal = TerminalModel(task.crewLeadOf.map { .crew(id: $0) } ?? .task(id: task.id), on: place.mac) }
                    .disabled(!place.mac.isConnected)
            }
            Section {
                if model.canChooseWorker, let task = model.task { Button("Account, model and effort…", systemImage: "cpu") { place.chooseWorker(of: task) } }
                if model.canMarkDone { action("Mark as done", "checkmark.circle") { await model.markDone() } }
                if model.canEdit, let task = model.task { Button("Edit…", systemImage: "pencil") { place.panel = .task(TaskForm(on: place.mac, editing: task)) } }
                if model.canMove { move }
                if model.canRestart { Button("Start the pipeline again…", systemImage: "arrow.counterclockwise") { asks = .restart } }
            }
            Section {
                if model.canUnarchive { action("Bring it back", "arrow.uturn.backward") { await model.unarchive() } }
                if model.canArchive { Button("Archive…", systemImage: "archivebox") { asks = .archive } }
                if model.canDelete { Button("Delete…", systemImage: "trash", role: .destructive) { asks = .delete } }
            }
        } label: {
            Label("Task actions", systemImage: "ellipsis.circle")
        }
        .darkens(while: asks != nil)
        .confirmationDialog(asks?.question ?? "", isPresented: Binding { asks != nil } set: { if !$0 { asks = nil } }, titleVisibility: .visible, presenting: asks) { loss in
            Button(loss.verb, role: .destructive) {
                Task {
                    switch loss {
                    case .archive: await model.archive(losing: true)
                    case .restart: await model.restart()
                    case .delete:
                        await model.delete()
                        if model.isDeleted { place.leave(model.id) }
                    }
                }
            }
        } message: {
            Text($0.words)
        }
        .disabled(model.task == nil)
    }

    private var move: some View {
        Menu {
            ForEach(place.mac.projects.filter { $0.archivedAt == nil && $0.id != model.task?.crewId }) { project in
                action(project.name.oneLine, "folder") { await model.move(to: project) }
            }
        } label: {
            Label("Move to a project", systemImage: "folder")
        }
    }

    private func action(_ title: String, _ icon: String, _ work: @escaping @MainActor () async -> Void) -> some View {
        Button(title, systemImage: icon) { Task { await work() } }.disabled(!place.mac.isConnected)
    }
}

/// Where a pipeline stands still, with what the user can do about it.
struct StopRow: View {
    let stop: TaskModel.Stop
    let model: TaskModel
    let place: Place

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            VStack(alignment: .leading, spacing: 2) {
                if let step = stop.step { Text(step.oneLine).font(.body.weight(.medium)) }
                Label(stop.message.visible, systemImage: "exclamationmark.octagon").labelStyle(.close).font(.callout).foregroundStyle(.red)
            }
            if stop.canRetry || stop.canSkip {
                HStack {
                    if stop.canRetry { AsyncButton { await model.retry(stop) } label: { Text("Try again") }.buttonStyle(.borderedProminent) }
                    if stop.canSkip { Button("Skip…") { place.panel = .skip(Skip(stop, of: model)) }.buttonStyle(.bordered) }
                }
                .disabled(!model.mac.isConnected)
            }
        }
        .padding(.vertical, 4)
    }
}
