import AgetorFeatures
import AgetorModels
import SwiftUI
import UIKit

/// Where the user is in one window: which list, which task, and which sheet. The screens draw it in one column or two, so nothing here
/// changes when the window does.
@MainActor @Observable final class Place {
    enum Tab: String, CaseIterable, Identifiable {
        case inbox = "Inbox", board = "Board", projects = "Projects"
        var id: Self { self }
    }

    let mac: MacModel
    var tab = Tab.inbox
    /// The project that the board shows only the tasks of.
    var project: Project.ID?
    /// The user writes in the filter of the board.
    var isFiltering = false
    /// The task that was chosen in the list, and the steps opened from it.
    var task: String? {
        didSet {
            trace("task \(oldValue ?? "-") > \(task ?? "-")")
            if task != oldValue { steps = [] }
            if task != nil { column = .detail }
        }
    }
    /// The task as the lists choose it. A list lets go of its choice when the row moves, as after an answer, and that must not close the task on the screen.
    var chosen: String? {
        get { task }
        set {
            trace("chosen \(newValue ?? "-") column \(column)")
            guard newValue != task, newValue != nil || column != .detail else { return }
            task = newValue
        }
    }
    /// What a window with room for one of them shows.
    var column = NavigationSplitViewColumn.sidebar { didSet { trace("column \(oldValue) > \(column)") } }
    var steps: [String] = []
    var sheet: DecisionSheet.Item?
    /// The browser and the devices of a task, over everything else.
    var live: LiveModel?
    /// The terminals of a task or a project, over everything else too.
    var terminal: TerminalModel?
    /// What is open to manage something, the screens on top of it, and the decision that it leads to.
    var panel: Panel? {
        didSet {
            guard panel != oldValue else { return }
            panelSteps = []
            panelDecision = nil
        }
    }
    var panelSteps: [Panel.Step] = []
    var panelDecision: DecisionSheet.Item?
    /// Where in its chat the user left each task, when that wasn't the end.
    @ObservationIgnored var positions: [String: Spot] = [:]
    /// What the user filled in on a card and did not send yet, by the card's id.
    var forms: [String: QuestionForm] = [:]
    var reasons: [String: String] = [:]
    @ObservationIgnored private var models: [String: TaskModel] = [:]

    init(mac: MacModel) {
        self.mac = mac
        _ = UIWindow.traced
    }

    /// The same one for as long as the window shows this Mac, with what was typed into it.
    func model(_ id: String) -> TaskModel {
        if let model = models[id] { return model }
        let model = TaskModel(id: id, on: mac)
        models[id] = model
        return model
    }

    func decide(_ subject: DecisionModel.Subject) {
        let item = DecisionSheet.Item(model: DecisionModel(subject, on: mac))
        if panel == nil { sheet = item } else { panelDecision = item }
    }

    /// Opens the choice of who does a task: its account, model and effort.
    func chooseWorker(of task: BoardTask) {
        panel = if let project = task.crewLeadOf { .lead(ProjectForm(project, on: mac)) } else { .worker(TaskForm(on: mac, editing: task)) }
    }

    /// The task is gone, and so is its screen.
    func leave(_ id: String) {
        if steps.last == id {
            steps.removeLast()
        } else if task == id {
            task = nil
            column = .sidebar
        }
        models[id] = nil
    }

    func showTasks(of project: Project) {
        self.project = project.id
        tab = .board
    }

    /// The projects to choose one from, by name.
    var projects: [Project] { mac.projects.filter { $0.archivedAt == nil }.sorted { $0.name.localizedStandardCompare($1.name) == .orderedAscending } }

    /// The one that was chosen, while it is there.
    var shownProject: Project? { projects.first { $0.id == project } }

    // MARK: What this phone may manage

    var canMakeTasks: Bool { mac.offers("POST /tasks") }
    var canMakeProjects: Bool { mac.offers("POST /crews") }
    /// Whoever has a terminal can do anything on that computer.
    var canUseTerminals: Bool { mac.may(.configure) }
    var canSetUp: Bool { mac.offers("PATCH /pipelines/:id") }
}

/// A place in a chat: the last row on the screen, and how far it goes on below the field, or ends above it.
struct Spot: Equatable {
    let row: Transcript.Row.ID
    let below: CGFloat
}

extension UIWindow {
    static let traced: Void = {
        guard let old = class_getInstanceMethod(UIWindow.self, #selector(UIWindow.sendEvent(_:))), let new = class_getInstanceMethod(UIWindow.self, #selector(UIWindow.tracedSend(_:))) else { return }
        method_exchangeImplementations(old, new)
    }()

    @objc func tracedSend(_ event: UIEvent) {
        for touch in event.allTouches ?? [] where touch.phase == .began { trace("touch \(touch.location(in: nil))") }
        tracedSend(event)
    }
}

@MainActor func trace(_ line: String) {
    let file = URL.documentsDirectory.appending(path: "chat.txt")
    let text = "\(Date.now.timeIntervalSince1970) [nav \(ProcessInfo.processInfo.arguments.contains("-chosen-list"))] \(line)\n"
    if let handle = try? FileHandle(forWritingTo: file) {
        _ = try? handle.seekToEnd()
        try? handle.write(contentsOf: Data(text.utf8))
        try? handle.close()
    } else {
        try? Data(text.utf8).write(to: file)
    }
}
