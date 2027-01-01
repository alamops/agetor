import AgetorFeatures
import AgetorModels
import SwiftUI

/// What is open over the lists to manage something. It holds what the user typed, which outlives the lock.
enum Panel: Hashable, Identifiable {
    case task(TaskForm)
    /// Only who does a task.
    case worker(TaskForm)
    /// Only who leads a project.
    case lead(ProjectForm)
    case project(ProjectForm)
    case pipelines
    case agents
    case accounts
    case archive
    /// The texts from outside that a project's orchestrator read.
    case outside(ProjectForm)
    case plan(PlanEdit)
    case skip(Skip)

    var id: Self { self }

    /// The user would lose something by closing it.
    @MainActor var isUnsaved: Bool {
        switch self {
        case .task(let form), .worker(let form): form.isChanged
        case .lead(let form): form.leader != nil
        case .project(let form): form.isUnsaved
        case .plan(let edit): edit.isChanged
        case .skip(let skip): skip.isChanged
        case .pipelines, .agents, .accounts, .archive, .outside: false
        }
    }

    /// What a panel shows on top of itself.
    enum Step: Hashable {
        case pipeline(PipelineForm)
        case step(PipelineForm, String)
        case agent(AgentForm)
        case folders(ProjectForm)
        /// A folder of the Mac. Nil is the user's own.
        case browse(ProjectForm, String?)
        case note(ProjectForm, String?)
        case lead(ProjectForm)

        @MainActor var isUnsaved: Bool {
            switch self {
            case .pipeline(let form), .step(let form, _): form.isChanged
            case .agent(let form): form.isChanged
            // These belong to the panel's own form.
            case .folders, .browse, .note, .lead: false
            }
        }
    }
}

/// A plan that the user changes before they approve it.
@MainActor @Observable final class PlanEdit: SameObject {
    let plan: TaskPlan
    let taskId: String
    var text: String
    /// What the user is asked to sign for it.
    var decision: DecisionModel?
    var isChanged: Bool { text != plan.editedContent ?? plan.content }

    init(_ plan: TaskPlan, of taskId: String) {
        self.plan = plan
        self.taskId = taskId
        text = plan.editedContent ?? plan.content
    }
}

/// Where a pipeline goes on without the step that it stands still at.
@MainActor @Observable final class Skip: SameObject {
    let model: TaskModel
    let stop: TaskModel.Stop
    var steps: Set<String> = []
    var summary = ""
    var isChanged: Bool { !steps.isEmpty || !summary.isEmpty }

    init(_ stop: TaskModel.Stop, of model: TaskModel) {
        self.stop = stop
        self.model = model
    }
}

struct PanelView: View {
    @Bindable var place: Place
    let panel: Panel

    var body: some View {
        NavigationStack(path: $place.panelSteps) {
            root.navigationDestination(for: Panel.Step.self) { pushed($0) }
        }
        .darkened()
        // On any screen of it: a swipe closes the whole panel.
        .interactiveDismissDisabled(panel.isUnsaved || place.panelSteps.contains(where: \.isUnsaved))
        .sheet(item: $place.panelDecision) { DecisionSheet(item: $0).id($0.id).endsDictation() }
    }

    @ViewBuilder private var root: some View {
        switch panel {
        case .task(let form): TaskEditor(form: form, place: place)
        case .worker(let form): WorkerEditor(form: form, place: place)
        case .lead(let form): LeadEditor(form: form) { place.panel = nil }
        case .project(let form): ProjectEditor(form: form, place: place)
        case .pipelines: PipelineList(place: place)
        case .agents: AgentList(place: place)
        case .accounts: AccountList(place: place)
        case .archive: ArchiveView(place: place)
        case .outside(let form): OutsideView(form: form, place: place)
        case .plan(let edit): PlanEditor(edit: edit, place: place)
        case .skip(let skip): SkipView(skip: skip, place: place)
        }
    }

    @ViewBuilder private func pushed(_ step: Panel.Step) -> some View {
        switch step {
        case .pipeline(let form): PipelineEditor(form: form, place: place)
        case .step(let form, let id): StepEditor(form: form, id: id, place: place)
        case .agent(let form): AgentEditor(form: form, place: place)
        case .folders(let form): FolderList(form: form, place: place)
        case .browse(let form, let path): FolderBrowser(form: form, path: path, place: place)
        case .note(let form, let id): NoteEditor(form: form, id: id, place: place)
        case .lead(let form): LeadEditor(form: form) { place.panelSteps = [] }
        }
    }
}

/// The bar over a form: saving it, or leaving it, which asks first when something would be lost.
struct EditorBar: ViewModifier {
    let title: String
    var verb = "Save"
    let isChanged: Bool
    let canSave: Bool
    /// What is missing, or nil.
    var obstacle: String?
    let problem: Problem?
    let save: @MainActor () async -> Void
    let close: @MainActor () -> Void
    @State private var asks = false
    @Environment(Dictation.self) private var dictation: Dictation?

    /// What is still being said goes with the rest.
    private func discard() {
        dictation?.cancel()
        close()
    }

    func body(content: Content) -> some View {
        content
            .navigationTitle(title)
            .navigationBarTitleDisplayMode(.inline)
            .navigationBarBackButtonHidden()
            .darkens(while: asks)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(isChanged ? "Cancel" : "Close") { if isChanged { asks = true } else { discard() } }
                        .confirmationDialog("Discard what you changed?", isPresented: $asks, titleVisibility: .visible) {
                            Button("Discard changes", role: .destructive) { discard() }
                        }
                }
                ToolbarItem(placement: .confirmationAction) {
                    AsyncButton(sendsText: true) { await save() } label: { Text(verb) }.disabled(!canSave)
                }
            }
            .bar(.bottom) {
                if problem?.text != nil || (isChanged && obstacle != nil) {
                    VStack(alignment: .leading, spacing: 6) {
                        ProblemText(problem: problem)
                        if isChanged, let obstacle { Text(obstacle).font(.footnote).foregroundStyle(.secondary) }
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(14)
                    .glass(in: .rect(cornerRadius: 18, style: .continuous))
                    .padding(.horizontal, 16)
                    .padding(.bottom, 8)
                }
            }
    }
}

/// The bar over a list: only a way out, when it is not on top of another screen.
struct PanelBar: ViewModifier {
    let title: String
    let place: Place

    func body(content: Content) -> some View {
        content
            .navigationTitle(title)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .confirmationAction) { Button("Done") { place.panel = nil }.keyboardShortcut(.cancelAction) } }
    }
}

/// A line with a smaller one below it.
struct TitledText: View {
    let title: String
    let detail: String?

    init(_ title: String, _ detail: String? = nil) {
        self.title = title
        self.detail = detail
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(title)
            if let detail, !detail.isEmpty { Text(detail).font(.footnote).foregroundStyle(.secondary) }
        }
    }
}

/// With the sign of what it is, for a list to choose from.
struct TiledText: View {
    let title: String
    let detail: String?
    let icon: String
    var tone = Tone.accent

    init(_ title: String, _ detail: String? = nil, icon: String, tone: Tone = .accent) {
        self.title = title
        self.detail = detail
        self.icon = icon
        self.tone = tone
    }

    var body: some View {
        HStack(spacing: 13) {
            Tile(icon: icon, tone: tone, base: 38)
            TitledText(title, detail).frame(maxWidth: .infinity, alignment: .leading)
        }
        .padding(.vertical, 3)
        .contentShape(.rect)
    }
}

/// Who works on it: the account, its model, the effort, the speed and the mode. It stands in a section of a form.
struct LaunchFields: View {
    @Binding var launch: Launch
    let options: LaunchOptions
    /// An orchestrator asks before it uses a tool, whoever leads, so there is no mode to choose, and no speed.
    var isLead = false

    private var account: LaunchHarness? { options.harness(launch.harness) }
    private var model: LaunchModel? { account?.models.first { $0.id == launch.model } }
    private var mode: LaunchMode? { account?.modes.first { $0.id == launch.mode } }

    var body: some View {
        Picker("Account", selection: Binding { launch.harness } set: { id in if let new = options.harness(id) { launch.choose(new, insteadOf: account) } }) {
            ForEach(options.harnesses.filter { $0.enabled || $0.id == launch.harness }) { Text($0.label.oneLine).tag($0.id) }
            if account == nil { Text(launch.harness.oneLine).tag(launch.harness) }
        }
        if let obstacle = account?.obstacle { Label(obstacle.visible, systemImage: "exclamationmark.triangle").font(.footnote).foregroundStyle(Color.asks) }
        if let account {
            Picker("Model", selection: Binding { launch.model } set: { id in if let id { launch.choose(model: id, of: account) } }) {
                ForEach(account.models) { Text($0.label.oneLine).tag(String?.some($0.id)) }
                if model == nil { Text(launch.model?.oneLine ?? "The account's own").tag(launch.model) }
            }
        }
        if let model, !model.efforts.isEmpty {
            Picker("Effort", selection: $launch.effort) {
                ForEach(model.efforts) { Text($0.label.oneLine).tag(String?.some($0.id)) }
                if !model.efforts.contains(where: { $0.id == launch.effort }) { Text(launch.effort?.oneLine ?? "The model's own").tag(launch.effort) }
            }
        }
        if !isLead, let model, model.speeds.count > 1 {
            Picker("Speed", selection: $launch.speed) { ForEach(model.speeds) { Text($0.label.oneLine).tag(Speed(rawValue: $0.id)) } }
        }
        if !isLead, let account {
            Picker("Mode", selection: $launch.mode) {
                ForEach(account.modes) { Text($0.label.oneLine).tag(String?.some($0.id)) }
                if mode == nil { Text(launch.mode?.oneLine ?? "The account's own").tag(launch.mode) }
            }
            if let hint = mode?.hint { Text(hint.visible).font(.footnote).foregroundStyle(.secondary) }
            if mode?.runsWithoutAsking == true { Label("Acts without asking you", systemImage: "bolt.fill").labelStyle(.close).font(.footnote).foregroundStyle(Color.asks) }
        }
    }
}

/// A number that may be left out, such as a limit.
struct LimitField: View {
    let title: String
    var what: String?
    var prompt = "No limit"
    @Binding var value: Int64?
    let max: Int64

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            LabeledContent(title) {
                TextField(prompt, text: Binding { value.map(String.init) ?? "" } set: { text in value = Int64(text.filter(\.isWholeNumber)).flatMap { $0 > 0 ? Swift.min($0, max) : nil } })
                    .keyboardType(.numberPad)
                    .multilineTextAlignment(.trailing)
                    .frame(minWidth: 60, maxWidth: 110)
                    .accessibilityLabel(title)
            }
            if let what { Text(what).font(.footnote).foregroundStyle(.secondary) }
        }
    }
}

/// The names of skills, which the agents know from the folders on the Mac.
struct SkillFields: View {
    @Binding var skills: [String]
    @State private var name = ""

    private var word: String { name.trimmingCharacters(in: .whitespacesAndNewlines) }

    var body: some View {
        ForEach(skills, id: \.self) { Text($0.oneLine) }.onDelete { skills.remove(atOffsets: $0) }
        HStack {
            TextField("Name of a skill", text: $name).textInputAutocapitalization(.never).autocorrectionDisabled().onSubmit(add)
            Button("Add", action: add).disabled(word.isEmpty || skills.contains(word))
        }
    }

    private func add() {
        guard !word.isEmpty, !skills.contains(word) else { return }
        skills.append(word)
        name = ""
    }
}

/// While the Mac's lists are read for the first time, or why that failed.
struct LibraryGate<Content: View>: View {
    let mac: MacModel
    @ViewBuilder let content: Content

    var body: some View {
        if mac.library.isRead {
            content
        } else if let text = mac.library.problem?.text {
            ContentUnavailableView {
                Label("It can't be shown", systemImage: "wifi.exclamationmark")
            } description: {
                Text(text)
            } actions: {
                AsyncButton { await mac.library.read() } label: { Text("Try again") }.buttonStyle(.other)
            }
        } else {
            Waiting(text: "Reading from your computer")
        }
    }
}
