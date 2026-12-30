import AgetorFeatures
import AgetorModels
import SwiftUI

/// A new task, or other words and another agent for one that is there.
struct TaskEditor: View {
    @Bindable var form: TaskForm
    let place: Place

    private var isNew: Bool { form.task == nil }

    var body: some View {
        LibraryGate(mac: form.mac) {
            CardForm {
                Section {
                    TextField("What should it do?", text: $form.prompt, axis: .vertical).lineLimit(4...14).dictates(into: $form.prompt)
                    TextField(isNew ? "Title (optional)" : "Title", text: $form.title)
                    Picker("Kind", selection: $form.type) {
                        Text("Task").tag(TaskType.task)
                        Text("Bug").tag(TaskType.bug)
                        Text("Spike").tag(TaskType.spike)
                        if case .unknown(let name) = form.type { Text(name.oneLine).tag(form.type) }
                    }
                }
                if isNew { folders }
                worker
                if isNew {
                    Section { Toggle("Run it now", isOn: $form.startsNow) } footer: {
                        Text(form.startsNow ? "It starts as soon as it is saved, or waits in line when the project is at its limit." : "It waits in Backlog until you run it.")
                    }
                }
            }
        }
        .modifier(
            EditorBar(
                title: isNew ? "New task" : "Edit the task", verb: isNew ? "Create" : "Save", isChanged: form.isChanged, canSave: form.canSave && (isNew || form.isChanged),
                obstacle: form.obstacle, problem: form.problem, save: save, close: { place.panel = nil })
        )
        .task { await form.load() }
    }

    @ViewBuilder private var folders: some View {
        Section {
            Picker("Project", selection: $form.project) {
                if form.project == nil { Text("Choose").tag(String?.none) }
                ForEach(form.projects) { Text($0.name.oneLine).tag(String?.some($0.id)) }
            }
            if let setup = form.setup, setup.id == form.project {
                ForEach(setup.folders, id: \.path) { folder in
                    let isOn = form.folders.contains(folder.path)
                    Toggle(isOn: Binding { form.folders.contains(folder.path) } set: { on in if on { form.folders.insert(folder.path) } else { form.folders.remove(folder.path) } }) {
                        TitledText(folder.path.folderName.oneLine, folder.path.visible)
                    }
                    if isOn, form.hasCopy {
                        Picker("Starts from", selection: Binding { form.bases[folder.path] ?? "" } set: { form.bases[folder.path] = $0 }) {
                            Text(folder.base?.oneLine ?? "What is checked out").tag("")
                            ForEach(form.branches[folder.path] ?? [], id: \.self) { Text($0.oneLine).tag($0) }
                        }
                        .task { await form.readBranches(of: folder.path) }
                    }
                }
                Toggle("On a branch and a copy of its own", isOn: $form.hasCopy)
            } else if form.project != nil, form.problem != nil {
                AsyncButton { await form.readProject() } label: { Text("Try again") }
            }
        } footer: {
            if !form.hasCopy { Text("It changes the files in the folder itself, beside whatever else works there.") }
        }
    }

    @ViewBuilder private var worker: some View {
        // The Agent that a task was made with keeps it.
        if let agent = form.task?.agentProfile {
            Section("Who does it") { LabeledContent("Agent", value: agent.name.oneLine) }
        } else {
            Section("Who does it") {
                if isNew {
                    Picker("Done by", selection: $form.runner) {
                        Text("An account").tag(TaskForm.Runner.account)
                        if !form.agents.isEmpty { Section("Agents") { ForEach(form.agents) { Text($0.name.oneLine).tag(TaskForm.Runner.agent($0.id)) } } }
                        if !form.pipelines.isEmpty { Section("Pipelines") { ForEach(form.pipelines) { Text($0.name.oneLine).tag(TaskForm.Runner.pipeline($0.id)) } } }
                    }
                }
                if form.runner == .account, let launch = form.launch, let options = form.mac.library.options {
                    LaunchFields(launch: Binding { form.launch ?? launch } set: { form.launch = $0 }, options: options)
                }
            }
        }
    }

    private func save() async {
        guard let id = await form.save() else { return }
        place.panel = nil
        guard isNew else { return }
        place.task = id
        let task = place.model(id)
        if form.startsNow { await task.run() }
    }
}

/// Who does a task that is there: its account, model and effort, without the rest of it.
struct WorkerEditor: View {
    @Bindable var form: TaskForm
    let place: Place

    var body: some View {
        LibraryGate(mac: form.mac) {
            CardForm {
                if let launch = form.launch, let options = form.mac.library.options {
                    Section {
                        LaunchFields(launch: Binding { form.launch ?? launch } set: { form.launch = $0 }, options: options).disabled(form.isWorking)
                    } footer: {
                        if form.isWorking, let obstacle = form.obstacle {
                            Text(obstacle)
                        } else if form.losesConversation {
                            Text("This account starts a new conversation, and doesn't know what was said here so far.")
                        }
                    }
                }
            }
        }
        .modifier(
            EditorBar(
                title: "Who does it", isChanged: form.isChanged, canSave: form.canSave && form.isChanged, obstacle: form.obstacle, problem: form.problem,
                save: { if await form.save() != nil { place.panel = nil } }, close: { place.panel = nil })
        )
        .task { await form.load() }
    }
}

extension String {
    var folderName: String { split(separator: "/").last.map(String.init) ?? self }
}

/// The text of a plan, to change before a yes. Saving it takes the user's signature, because the agent follows what it says.
struct PlanEditor: View {
    @Bindable var edit: PlanEdit
    let place: Place

    var body: some View {
        TextEditor(text: $edit.text)
            .font(.callout.monospaced())
            .autocorrectionDisabled()
            .padding(.horizontal, 12)
            .formLook()
            .modifier(
                EditorBar(
                    title: "Edit the plan", verb: "Next", isChanged: edit.isChanged, canSave: edit.isChanged && !edit.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
                    problem: nil, save: {
                        place.decide(.approval(Approval(.editedPlan(edit.plan, text: edit.text), of: edit.taskId)))
                        edit.decision = place.panelDecision?.model
                    }, close: { place.panel = nil })
            )
            // The sheet closes itself then, so the place may not hold the decision any more.
            .onChange(of: edit.decision?.phase) { if edit.decision?.phase == .done { place.panel = nil } }
    }
}

/// Going on in a pipeline without the step that it stands still at.
struct SkipView: View {
    @Bindable var skip: Skip
    let place: Place

    var body: some View {
        let choices = skip.model.nextSteps
        CardForm {
            Section {
                if let step = skip.stop.step { LabeledContent("Skips", value: step.oneLine) }
                Text(skip.stop.message.visible).font(.callout)
            }
            Section {
                ForEach(choices) { step in
                    Toggle(step.label.oneLine, isOn: Binding { skip.steps.contains(step.id) } set: { on in if on { skip.steps.insert(step.id) } else { skip.steps.remove(step.id) } })
                }
            } header: {
                Text("Goes on with")
            } footer: {
                Text(skip.steps.isEmpty ? "Without a step the pipeline ends here." : "These steps start now.")
            }
            Section("What they should know") {
                TextField("What was done, and what is left (optional)", text: $skip.summary, axis: .vertical).lineLimit(3...10).dictates(into: $skip.summary)
            }
        }
        .modifier(
            EditorBar(
                title: "Skip a step", verb: skip.steps.isEmpty ? "End it" : "Go on", isChanged: skip.isChanged, canSave: place.mac.isConnected,
                problem: skip.model.problem,
                save: {
                    if await skip.model.skip(skip.stop, to: choices.map(\.id).filter(skip.steps.contains), summary: skip.summary) { place.panel = nil }
                }, close: { place.panel = nil }))
    }
}
