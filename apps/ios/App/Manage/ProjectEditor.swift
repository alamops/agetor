import AgetorFeatures
import AgetorModels
import AgetorSession
import SwiftUI

/// The settings of a project, or those of a new one.
struct ProjectEditor: View {
    @Bindable var form: ProjectForm
    let place: Place
    @State private var asksToDelete = false

    private var isNew: Bool { form.id == nil }

    var body: some View {
        Group {
            if form.isRead {
                CardForm {
                    if !form.isEarlierTasks { words }
                    folders
                    if !isNew { notes }
                    uses
                    orchestrator
                    // For the rest a new project gets the Mac's own values.
                    if !isNew {
                        limits
                        git
                        away
                    }
                }
            } else if let text = form.problem?.text {
                ContentUnavailableView {
                    Label("It can't be shown", systemImage: "wifi.exclamationmark")
                } description: {
                    Text(text)
                } actions: {
                    AsyncButton { await form.load() } label: { Text("Try again") }.buttonStyle(.other)
                }
            } else {
                Waiting(text: "Reading from your computer")
            }
        }
        .modifier(
            EditorBar(
                title: isNew ? "New project" : form.setup.name.oneLine, verb: isNew ? "Create" : "Save", isChanged: form.isChanged, canSave: form.canSave,
                obstacle: form.setup.name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? "Give it a name." : nil, problem: form.isRead ? form.problem : nil, save: save,
                close: { place.panel = nil })
        )
        .task { await form.load() }
    }

    private func save() async {
        guard let id = await form.save() else { return }
        place.panel = nil
        guard isNew, !form.setup.leadOff else { return }
        // A new project starts with a word to its orchestrator.
        if let lead = try? await place.mac.openLead(of: id) { place.task = lead }
    }

    private var words: some View {
        Section {
            TextField("Name", text: $form.setup.name)
            TextField("What every agent should know (optional)", text: $form.setup.instructions, axis: .vertical).lineLimit(3...12).dictates(into: $form.setup.instructions)
        }
    }

    private var folders: some View {
        Section {
            ForEach(form.setup.folders, id: \.path) { folder in TitledText(folder.path.folderName.oneLine, folder.path.visible) }
                .onDelete { form.setup.folders.remove(atOffsets: $0) }
            NavigationLink(value: Panel.Step.folders(form)) { Label("Add a folder", systemImage: "folder.badge.plus") }
        } header: {
            Text("Folders")
        } footer: {
            Text("The code that its tasks work on. Swipe to take one out: nothing on the disk changes.")
        }
    }

    private var notes: some View {
        Section {
            ForEach(form.setup.notes) { note in
                NavigationLink(value: Panel.Step.note(form, note.id)) {
                    VStack(alignment: .leading, spacing: 2) {
                        Text(note.text.visible).lineLimit(3)
                        if note.byLead { Text("Written by the orchestrator").font(.caption).foregroundStyle(.secondary) }
                    }
                }
            }
            NavigationLink(value: Panel.Step.note(form, nil)) { Label("Write a note", systemImage: "note.text.badge.plus") }
        } header: {
            Text("Notes")
        } footer: {
            Text("Facts and decisions that the orchestrator and its tasks get. A note is saved by itself.")
        }
    }

    @ViewBuilder private var uses: some View {
        let library = form.mac.library
        if !library.pipelines.isEmpty {
            Section {
                ForEach(library.pipelines) { pipeline in
                    Toggle(isOn: pipelineSwitch(pipeline.id)) { TitledText(pipeline.name.oneLine, pipeline.purpose?.visible) }
                    if !form.setup.leadOff, form.setup.pipelines.contains(where: { $0.pipelineId == pipeline.id }) {
                        Toggle("The orchestrator does its reviews", isOn: pipelineReviews(pipeline.id)).font(.subheadline).padding(.leading)
                    }
                }
            } header: {
                Text("Pipelines")
            }
        }
        if !library.agents.isEmpty {
            Section("Agents") {
                ForEach(library.agents) { agent in Toggle(isOn: agentSwitch(agent.id)) { TitledText(agent.name.oneLine, agent.purpose?.visible) } }
            }
        }
        if !isNew {
            Section {
                SkillFields(skills: $form.setup.skills)
            } header: {
                Text("Skills")
            } footer: {
                Text("By the names that they have on your computer.")
            }
        }
    }

    private func pipelineSwitch(_ id: String) -> Binding<Bool> {
        Binding {
            form.setup.pipelines.contains { $0.pipelineId == id }
        } set: { on in
            form.setup.pipelines.removeAll { $0.pipelineId == id }
            if on { form.setup.pipelines.append(ProjectPipeline(pipelineId: id, leadReviews: false)) }
        }
    }

    /// The list can get shorter while this is on screen, so these look for their place each time.
    private func pipelineReviews(_ id: String) -> Binding<Bool> {
        Binding {
            form.setup.pipelines.first { $0.pipelineId == id }?.leadReviews ?? false
        } set: { on in
            if let index = form.setup.pipelines.firstIndex(where: { $0.pipelineId == id }) { form.setup.pipelines[index].leadReviews = on }
        }
    }

    private func gitLevel(_ grant: GitSwitch) -> Binding<String> {
        Binding {
            form.setup.git.first { $0.id == grant.id }?.level ?? grant.level
        } set: { level in
            if let index = form.setup.git.firstIndex(where: { $0.id == grant.id }) { form.setup.git[index].level = level }
        }
    }

    private func agentSwitch(_ id: String) -> Binding<Bool> {
        Binding {
            form.setup.agents.contains { $0.profileId == id }
        } set: { on in
            form.setup.agents.removeAll { $0.profileId == id }
            if on { form.setup.agents.append(ProjectAgent(profileId: id)) }
        }
    }

    private var orchestrator: some View {
        Section {
            Toggle("Has an orchestrator", isOn: Binding { !form.setup.leadOff } set: { form.setup.leadOff = !$0 })
            if !form.setup.leadOff {
                if !isNew { NavigationLink("Who leads", value: Panel.Step.lead(form)) }
                Picker("New tasks start", selection: $form.setup.autonomy) {
                    Text("After your OK").tag(CrewAutonomy.propose)
                    Text("By themselves").tag(CrewAutonomy.run)
                }
                Text(
                    form.setup.autonomy == .run
                        ? "After it read text from outside, such as an issue somebody wrote, they wait until you trust that text."
                        : "Each one waits in Backlog until you run it."
                )
                .font(.footnote).foregroundStyle(.secondary)
                Picker("Custom pipelines", selection: $form.setup.customPipelines) {
                    Text("Off").tag(CrewCustomPipelines.off)
                    Text("Ask me").tag(CrewCustomPipelines.ask)
                    Text("Allowed").tag(CrewCustomPipelines.allowed)
                }
                Text(customWords).font(.footnote).foregroundStyle(.secondary)
            }
        } header: {
            Text("Orchestrator")
        } footer: {
            if form.setup.leadOff { Text("You make every task yourself.") }
        }
    }

    private var customWords: String {
        switch form.setup.customPipelines {
        case .allowed: "When no pipeline fits, it can put steps together for one task from the Agents of this project."
        case .ask: "It can put steps together for one task from the Agents of this project. Such a task waits until you run it."
        default: "Every task runs on one Agent or on a pipeline of this project."
        }
    }

    private var limits: some View {
        Section("Limits") {
            LimitField(title: "Tasks at once", what: "Over the limit, tasks wait in line and start by themselves.", value: $form.setup.maxParallel, max: 100)
            if !form.setup.leadOff, form.setup.autonomy == .run {
                LimitField(
                    title: "Starts without a message from you", what: "After this many tasks, the next ones wait until you write to the orchestrator.", value: $form.setup.maxStarts,
                    max: 1000)
                LimitField(
                    title: "Tries of one task", what: "How often the orchestrator may try a failed task again without a message from you.", value: $form.setup.maxRetries, max: 1000)
                LimitField(title: "Agents in one task", what: "Steps and helpers together. A task with more steps waits for your OK.", value: $form.setup.maxAgents, max: 1000)
                LimitField(
                    title: "Quota to keep free (%)", what: "With less than this left, nothing is started on an account. Only for those with a usage meter.", prompt: "None",
                    value: $form.setup.quotaReserve, max: 99)
            }
            if form.setup.follow == "act" {
                LimitField(
                    title: "Rounds with a bot", what: "How often in a row a task may work on what only bots wrote. After that it asks you.", value: $form.setup.maxRounds, max: 1000)
            }
        }
    }

    private var git: some View {
        Section {
            ForEach(form.setup.git) { grant in
                VStack(alignment: .leading, spacing: 4) {
                    Picker(grant.label.oneLine, selection: gitLevel(grant)) { ForEach(grant.levels) { Text($0.label.oneLine).tag($0.id) } }
                    if let hint = grant.hint { Text(hint.visible).font(.footnote).foregroundStyle(.secondary) }
                }
            }
            VStack(alignment: .leading, spacing: 4) {
                Picker("When a pull request changes", selection: $form.setup.follow) { ForEach(form.setup.followChoices) { Text($0.label.oneLine).tag($0.id) } }
                if let hint = form.setup.followChoices.first(where: { $0.id == form.setup.follow })?.hint { Text(hint.visible).font(.footnote).foregroundStyle(.secondary) }
            }
        } header: {
            Text("Git")
        } footer: {
            Text("What its agents may do on GitHub, GitLab and Bitbucket, under your account.")
        }
    }

    private var away: some View {
        Section {
            if form.setup.archivedAt == nil {
                AsyncButton { if await form.archive(true) { place.panel = nil } } label: { Label("Archive the project", systemImage: "archivebox") }
                    .disabled(form.isUnsaved)
                if form.isUnsaved { Text("Save what you changed before you archive it.").font(.footnote).foregroundStyle(.secondary) }
            } else {
                AsyncButton { _ = await form.archive(false) } label: { Label("Restore the project", systemImage: "arrow.uturn.backward") }
            }
            if !form.isEarlierTasks {
                Button("Delete the project…", systemImage: "trash", role: .destructive) { asksToDelete = true }
                    .listItemTint(.red)
                    .darkens(while: asksToDelete)
                    .confirmationDialog("Delete “\(form.setup.name.oneLine)”?", isPresented: $asksToDelete, titleVisibility: .visible) {
                        Button("Delete the project", role: .destructive) {
                            Task {
                                await form.delete()
                                if form.isDeleted { place.panel = nil }
                            }
                        }
                    } message: {
                        Text("Its tasks stay, under Earlier tasks. Folders, pipelines and Agents are not touched.")
                    }
            }
        }
        .disabled(!form.mac.isConnected || form.isSending)
    }
}

/// The folders that Agetor knows on the Mac, and the way to one that it doesn't.
struct FolderList: View {
    let form: ProjectForm
    let place: Place

    var body: some View {
        let new = form.mac.library.folders.filter { folder in !form.setup.folders.contains { $0.path == folder.path } }
        CardRows {
            if !new.isEmpty {
                Section("On your computer") {
                    ForEach(new, id: \.path) { folder in
                        Button {
                            form.setup.folders.append(ProjectFolder(path: folder.path))
                            place.panelSteps = []
                        } label: {
                            TiledText(folder.name.oneLine, folder.path.visible, icon: "folder.fill")
                        }
                        .tint(.primary)
                    }
                }
            }
            if form.mac.offers("GET /projects/browse") {
                NavigationLink(value: Panel.Step.browse(form, nil)) { Label("Look through the computer", systemImage: "desktopcomputer") }
            }
        }
        .navigationTitle("Add a folder")
        .navigationBarTitleDisplayMode(.inline)
    }
}

/// The folders inside one, each a step further in.
struct FolderBrowser: View {
    let form: ProjectForm
    let path: String?
    let place: Place
    @State private var listing: FolderListing?
    @State private var problem: Problem?

    var body: some View {
        CardRows {
            if let listing {
                if path == nil, let parent = listing.parent {
                    NavigationLink(value: Panel.Step.browse(form, parent)) { Label("The folder above", systemImage: "arrow.turn.left.up") }
                }
                Section {
                    ForEach(listing.folders, id: \.self) { name in
                        NavigationLink(value: Panel.Step.browse(form, listing.path == "/" ? "/\(name)" : "\(listing.path)/\(name)")) { Label(name.oneLine, systemImage: "folder") }
                    }
                } footer: {
                    if listing.folders.isEmpty { Text("There is no folder in it.") } else if listing.more { Text("Only the first ones are shown.") }
                }
            } else if problem == nil {
                ProgressView().frame(maxWidth: .infinity)
            }
        }
        .navigationTitle((listing?.path ?? path)?.folderName.oneLine ?? "Your computer")
        .navigationBarTitleDisplayMode(.inline)
        .bar(.bottom) {
            VStack(alignment: .leading, spacing: 8) {
                ProblemText(problem: problem)
                if let listing {
                    Text(listing.path.visible).font(.footnote).foregroundStyle(.secondary)
                    AsyncButton { await choose(listing.path) } label: {
                        Text(listing.isRepository ? "Add this repository" : "Add this folder").frame(maxWidth: .infinity)
                    }
                    .buttonStyle(.main)
                    .disabled(form.setup.folders.contains { $0.path == listing.path })
                }
            }
            .padding(14)
            .glass(in: .rect(cornerRadius: 24, style: .continuous))
            .padding(.horizontal, 16)
            .padding(.bottom, 8)
        }
        .task {
            do throws(Problem) {
                listing = try await form.mac.library.browse(path)
                problem = nil
            } catch { problem = error }
        }
    }

    private func choose(_ path: String) async {
        do throws(Problem) {
            if !form.mac.library.folders.contains(where: { $0.path == path }) { try await form.mac.library.add(folder: path) }
            if !form.setup.folders.contains(where: { $0.path == path }) { form.setup.folders.append(ProjectFolder(path: path)) }
            place.panelSteps = []
        } catch { problem = error }
    }
}

struct NoteEditor: View {
    @Bindable var form: ProjectForm
    let id: String?
    let place: Place

    private var key: String { id ?? "" }
    private var saved: String { form.text(ofNote: key) }
    private var text: String { form.notes[key] ?? saved }

    var body: some View {
        CardForm {
            Section {
                let words = Binding { text } set: { form.notes[key] = $0 }
                TextField("What they should know", text: words, axis: .vertical).lineLimit(5...20).dictates(into: words)
            } footer: {
                Text("The orchestrator and the tasks that it prepares get it.")
            }
            if let note = form.setup.notes.first(where: { $0.id == id }) {
                AsyncButton(role: .destructive) { if await form.delete(note) { place.panelSteps = [] } } label: { Label("Delete the note", systemImage: "trash") }.listItemTint(.red)
            }
        }
        .modifier(
            EditorBar(
                title: id == nil ? "New note" : "Note", isChanged: text != saved,
                canSave: !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && text != saved && !form.isSending && form.mac.isConnected, problem: form.problem,
                save: { if await form.save(note: id) { place.panelSteps = [] } },
                close: {
                    form.notes[key] = nil
                    place.panelSteps = []
                })
        )
    }
}

/// Whose session the orchestrator is.
struct LeadEditor: View {
    @Bindable var form: ProjectForm
    let close: @MainActor () -> Void
    @State private var problem: Problem?

    private var current: Launch? { form.id.flatMap { form.mac.lead(of: $0) }.map { Launch(of: $0) } }
    private var start: Launch? { current ?? form.mac.library.options.flatMap { Launch($0) } }
    private var isChanged: Bool { form.leader.map { $0 != current } ?? false }
    private var isWorking: Bool { form.id.flatMap { form.mac.lead(of: $0) }.map { [.running, .blocked].contains($0.column) } ?? false }

    var body: some View {
        LibraryGate(mac: form.mac) {
            CardForm {
                Section {
                    if let start, let options = form.mac.library.options {
                        LaunchFields(launch: Binding { form.leader ?? start } set: { form.leader = $0 == current ? nil : $0 }, options: options, isLead: true)
                    } else {
                        Text("No coding agent is turned on.").foregroundStyle(.secondary)
                    }
                } footer: {
                    Text(isWorking ? "Another account takes over when this turn has ended. It gets a summary of the conversation." : "Another account gets a summary of the conversation, and goes on from there.")
                }
            }
        }
        .task { await form.mac.library.read() }
        .modifier(
            EditorBar(
                title: "Who leads", isChanged: isChanged, canSave: isChanged && form.mac.isConnected, problem: problem, save: save,
                close: {
                    form.leader = nil
                    close()
                })
        )
    }

    private func save() async {
        guard let id = form.id, let leader = form.leader else { return }
        do throws(Problem) {
            _ = try await form.mac.openLead(of: id, with: leader)
            form.leader = nil
            close()
        } catch { problem = error }
    }
}

/// Texts that an orchestrator read and that somebody else wrote. Its tasks wait until the user trusts them.
struct OutsideView: View {
    let form: ProjectForm
    let place: Place

    var body: some View {
        CardRows {
            Section {
                ForEach(form.setup.outside) { text in
                    VStack(alignment: .leading, spacing: 8) {
                        Text(text.label.visible).font(.body.weight(.medium))
                        Text("Written by \(text.authors.map(\.oneLine).joined(separator: ", "))").font(.footnote).foregroundStyle(.secondary)
                        // The address comes from the text, so it is on screen, and nothing but the web opens.
                        if let address = text.url, let url = URL(string: address), url.scheme == "https" { Link(address.visible, destination: url).font(.footnote) }
                        if let project = form.id, let lead = form.mac.lead(of: project) {
                            Button("Trust it…") { place.decide(.approval(Approval(.trust(text, project: project), of: lead.id))) }
                                .buttonStyle(.other)
                                .disabled(!form.mac.isConnected || !form.mac.may(.operate) || !form.mac.offers("POST /crews/:id/trust"))
                        }
                    }
                    .padding(.vertical, 4)
                }
            } footer: {
                Text("A stranger can write instructions into a text like these. Read one before you trust it. Until then the tasks of this project wait for you.")
            }
        }
        .overlay {
            if form.setup.outside.isEmpty {
                if form.isRead {
                    ContentUnavailableView("Nothing to trust", systemImage: "checkmark.shield")
                } else if let text = form.problem?.text {
                    ContentUnavailableView {
                        Label("It can't be shown", systemImage: "wifi.exclamationmark")
                    } description: {
                        Text(text)
                    } actions: {
                        AsyncButton { await form.load() } label: { Text("Try again") }.buttonStyle(.other)
                    }
                } else {
                    Waiting(text: "Reading from your computer")
                }
            }
        }
        .modifier(PanelBar(title: "Texts from outside", place: place))
        .task { await form.load() }
        .onChange(of: place.panelDecision == nil) { Task { await form.load() } }
    }
}
