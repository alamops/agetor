import AgetorFeatures
import AgetorModels
import SwiftUI

struct PipelineList: View {
    let place: Place
    @State private var deleting: SavedPipeline?
    @State private var problem: Problem?

    var body: some View {
        let library = place.mac.library
        LibraryGate(mac: place.mac) {
            CardRows {
                ProblemText(problem: problem)
                ForEach(library.pipelines) { pipeline in
                    Button { place.panelSteps = [.pipeline(PipelineForm(pipeline, on: place.mac))] } label: {
                        TiledText(
                            pipeline.name.oneLine, pipeline.purpose.flatMap { $0.isEmpty ? nil : $0.visible } ?? pipeline.graph.steps.map(\.name.oneLine).joined(separator: ", "),
                            icon: "point.3.connected.trianglepath.dotted", tone: .shows)
                    }
                    .tint(.primary)
                    .swipeActions { Button("Delete", role: .destructive) { deleting = pipeline } }
                    .contextMenu { Button("Delete", systemImage: "trash", role: .destructive) { deleting = pipeline } }
                }
            }
            .overlay {
                if library.pipelines.isEmpty {
                    ContentUnavailableView(
                        "No pipelines yet", systemImage: "point.3.connected.trianglepath.dotted",
                        description: Text(library.agents.isEmpty ? "Make an Agent first. The steps of a pipeline are done by Agents." : "A pipeline lets Agents work one after another on one task."))
                }
            }
        }
        .toolbar {
            ToolbarItem(placement: .topBarLeading) { Button("New pipeline", systemImage: "plus") { place.panelSteps = [.pipeline(PipelineForm(nil, on: place.mac))] } }
        }
        .modifier(PanelBar(title: "Pipelines", place: place))
        .task { await library.read() }
        .darkens(while: deleting != nil)
        .confirmationDialog("Delete “\(deleting?.name.oneLine ?? "")”?", isPresented: Binding { deleting != nil } set: { if !$0 { deleting = nil } }, titleVisibility: .visible, presenting: deleting) {
            pipeline in
            Button("Delete the pipeline", role: .destructive) {
                Task { do throws(Problem) { try await library.delete(pipeline) } catch { problem = error } }
            }
        } message: { _ in
            Text("Tasks that run on it go on. Projects lose it.")
        }
    }
}

struct AgentList: View {
    let place: Place
    @State private var deleting: SavedAgent?
    @State private var problem: Problem?

    var body: some View {
        let library = place.mac.library
        LibraryGate(mac: place.mac) {
            CardRows {
                ProblemText(problem: problem)
                ForEach(library.agents) { agent in
                    Button { place.panelSteps = [.agent(AgentForm(agent, on: place.mac))] } label: {
                        TiledText(agent.name.oneLine, library.options?.line(agent.harness, agent.model) ?? agent.harness.oneLine, icon: "person.fill", tone: .works)
                    }
                    .tint(.primary)
                    .swipeActions { Button("Delete", role: .destructive) { deleting = agent } }
                    .contextMenu { Button("Delete", systemImage: "trash", role: .destructive) { deleting = agent } }
                }
            }
            .overlay {
                if library.agents.isEmpty {
                    ContentUnavailableView("No Agents yet", systemImage: "person.2", description: Text("An Agent is a coding agent with instructions of its own, such as a reviewer."))
                }
            }
        }
        .toolbar {
            ToolbarItem(placement: .topBarLeading) { Button("New Agent", systemImage: "plus") { place.panelSteps = [.agent(AgentForm(nil, on: place.mac))] } }
        }
        .modifier(PanelBar(title: "Agents", place: place))
        .task { await library.read() }
        .darkens(while: deleting != nil)
        .confirmationDialog("Delete “\(deleting?.name.oneLine ?? "")”?", isPresented: Binding { deleting != nil } set: { if !$0 { deleting = nil } }, titleVisibility: .visible, presenting: deleting) {
            agent in
            Button("Delete the Agent", role: .destructive) {
                Task { do throws(Problem) { try await library.delete(agent) } catch { problem = error } }
            }
        } message: { _ in
            Text("Tasks that were made with it keep it. Projects lose it, and pipelines need another one in its steps.")
        }
    }
}

struct AgentEditor: View {
    @Bindable var form: AgentForm
    let place: Place

    var body: some View {
        CardForm {
            Section {
                TextField("Name", text: $form.name)
                TextField("What it is for (optional)", text: $form.purpose, axis: .vertical).lineLimit(1...5).dictates(into: $form.purpose)
            }
            Section("Instructions") {
                TextField("How it works, what it looks at, when it is done", text: $form.instructions, axis: .vertical).lineLimit(5...20).dictates(into: $form.instructions)
            }
            if let launch = form.launch, let options = form.mac.library.options {
                Section("Runs on") { LaunchFields(launch: Binding { form.launch ?? launch } set: { form.launch = $0 }, options: options) }
            }
            Section {
                SkillFields(skills: $form.skills)
            } header: {
                Text("Skills")
            } footer: {
                Text("By the names that they have on your computer.")
            }
            Section { Toggle("May use the browser", isOn: Binding { !form.browserOff } set: { form.browserOff = !$0 }) }
        }
        .modifier(
            EditorBar(
                title: form.agent == nil ? "New Agent" : "Agent", verb: form.agent == nil ? "Create" : "Save", isChanged: form.isChanged, canSave: form.canSave && form.isChanged,
                obstacle: form.name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? "Give it a name." : nil, problem: form.problem,
                save: { if await form.save() { place.panelSteps = [] } }, close: { place.panelSteps = [] })
        )
        .task { await form.load() }
    }
}

/// The coding agents of the Mac: which are on, what they are called, and which one a new task starts with.
struct AccountList: View {
    let place: Place
    @State private var renaming: LaunchHarness?
    @State private var name = ""
    @State private var problem: Problem?

    var body: some View {
        let library = place.mac.library
        LibraryGate(mac: place.mac) {
            CardRows {
                ProblemText(problem: problem)
                if let options = library.options {
                    Section {
                        ForEach(options.harnesses) { account in
                            Toggle(isOn: changing { account.enabled } to: { on throws(Problem) in try await library.turn(account, on: on) }) {
                                TitledText(account.label.oneLine, account.enabled ? account.obstacle?.visible ?? account.account?.oneLine : account.obstacle?.visible)
                            }
                            .swipeActions { if !account.builtIn { rename(account).tint(.accentColor) } }
                            .contextMenu { if !account.builtIn { rename(account) } }
                            if account.enabled, let loads = account.profileMcpServers {
                                Toggle("Loads the MCP servers of its profile", isOn: changing { loads } to: { on throws(Problem) in try await library.loadServers(account, on) })
                                    .font(.subheadline)
                                    .padding(.leading)
                            }
                        }
                    } footer: {
                        Text(
                            "\(options.harnesses.contains { !$0.builtIn } ? "Swipe to rename one that you added. " : "")Signing in, keys, programs, adding an account and account stacks stay on your computer.")
                    }
                    Section("New work") {
                        Picker(
                            "Tasks start with",
                            selection: changing { options.defaultHarness } to: { id throws(Problem) in
                                if let account = options.harness(id) { try await library.prefer(account) }
                            }
                        ) {
                            if options.harness(options.defaultHarness) == nil { Text("The first one that is on").tag(options.defaultHarness) }
                            ForEach(options.usable) { Text($0.label.oneLine).tag(String?.some($0.id)) }
                        }
                        Toggle("New projects have an orchestrator", isOn: changing { options.newProjectsHaveLead } to: { on throws(Problem) in try await library.startProjectsWithLead(on) })
                    }
                }
            }
            .disabled(!place.mac.isConnected)
        }
        .modifier(PanelBar(title: "Coding agents", place: place))
        .task { await library.read() }
        .darkens(while: renaming != nil)
        .alert("Rename", isPresented: Binding { renaming != nil } set: { if !$0 { renaming = nil } }, presenting: renaming) { account in
            TextField("Name", text: $name)
            Button("Cancel", role: .cancel) {}
            Button("Save") {
                let name = name
                guard !name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return }
                Task { await attempt { () throws(Problem) in try await library.rename(account, to: name) } }
            }
        }
    }

    private func rename(_ account: LaunchHarness) -> some View {
        Button("Rename", systemImage: "pencil") {
            name = account.label
            renaming = account
        }
    }

    /// A control that shows what the Mac has. A change shows once the Mac has taken it.
    private func changing<Value>(_ value: @escaping @MainActor () -> Value, to change: @escaping @MainActor (Value) async throws(Problem) -> Void) -> Binding<Value> {
        Binding {
            value()
        } set: { new in
            Task { await attempt { () throws(Problem) in try await change(new) } }
        }
    }

    private func attempt(_ change: @MainActor () async throws(Problem) -> Void) async {
        do throws(Problem) {
            try await change()
            problem = nil
        } catch { problem = error.text == nil ? nil : error }
    }
}

/// The tasks and projects that the user put away.
struct ArchiveView: View {
    let place: Place
    @State private var tasks: [BoardTask]?
    @State private var problem: Problem?

    var body: some View {
        let projects = place.mac.projects.filter { $0.archivedAt != nil }
        List {
            if problem != nil { ProblemText(problem: problem).bareRow(above: 14) }
            if !projects.isEmpty {
                PartTitle(text: "Projects", count: projects.count).bareRow(above: 14)
                ForEach(projects) { project in
                    Button { place.panel = .project(ProjectForm(project.id, on: place.mac)) } label: {
                        HStack(spacing: 13) {
                            Monogram(name: project.name.visible)
                            Text(project.name.oneLine).font(.body.weight(.semibold)).frame(maxWidth: .infinity, alignment: .leading)
                        }
                        .padding(14)
                        .card()
                    }
                    .buttonStyle(.press)
                    .bareRow()
                }
            }
            if let tasks, !tasks.isEmpty {
                PartTitle(text: "Tasks", count: tasks.count).bareRow(above: 14)
                ForEach(tasks) { task in
                    Button {
                        place.panel = nil
                        place.task = task.id
                    } label: {
                        TaskRow(task: task, mac: place.mac)
                    }
                    .buttonStyle(.press)
                    .bareRow()
                }
            }
        }
        .cardList()
        .background { Sky() }
        .overlay {
            if tasks == nil, problem == nil {
                Waiting(text: "Reading from your computer")
            } else if tasks?.isEmpty == true, projects.isEmpty {
                ContentUnavailableView("Nothing is archived", systemImage: "archivebox")
            }
        }
        .modifier(PanelBar(title: "Archived", place: place))
        .task {
            do throws(Problem) { tasks = try await place.mac.archivedTasks() } catch { problem = error }
        }
    }
}
