import AgetorCrypto
import AgetorModels
import AgetorSession
import AgetorStore
import Foundation
import Testing

@testable import AgetorFeatures

@MainActor @Suite struct DemoTests {
    private func demo(isFull: Bool = false) async throws -> AppModel {
        let store = try Store(folder: .temporaryDirectory.appending(path: UUID().uuidString), secrets: MemorySecrets())
        let biometrics = AppServices.Biometrics(isReady: { false }, enrollment: { nil }, confirm: { _ in throw ApprovalError.unavailable })
        let app = AppModel(
            services: AppServices(
                store: store, keyring: Keyring(secrets: MemorySecrets(), maker: SoftwareKeys { _ in }), addresses: Addresses(relay: "ws://none", push: nil),
                biometrics: biometrics, version: "1"))
        await app.load()
        await app.becameActive()
        await app.showDemo(isFull: isFull)
        return app
    }

    @Test func takesNewTasksAndProjects() async throws {
        let app = try await demo()
        let mac = try #require(app.mac)
        try await eventually("the lists") { mac.isCurrent }
        let form = TaskForm(on: mac)
        await form.load()
        try await eventually("the project") { form.setup != nil }
        #expect(form.folders == ["/Users/demo/shop"] && form.branches.isEmpty)
        form.prompt = "Sell socks"
        let id = try #require(await form.save())
        try await eventually("the task") { mac.tasks[id] != nil }
        let task = TaskModel(id: id, on: mac)
        #expect(task.canRun)
        await task.run()
        try await eventually("it runs") { mac.tasks[id]?.column == .running }

        let project = ProjectForm(nil, on: mac)
        await project.load()
        project.setup.name = "Blog"
        project.setup.folders = [ProjectFolder(path: try await mac.library.browse("/Users/demo").path + "/blog")]
        let new = try #require(await project.save())
        try await eventually("the project") { mac.projects.contains { $0.id == new } }
        let lead = try await mac.openLead(of: new)
        try await eventually("its chat") { mac.lead(of: new)?.id == lead }
        let chat = TaskModel(id: lead, on: mac)
        await chat.open()
        chat.text = "What can you do?"
        await chat.send()
        try await eventually("its answer") { chat.transcript.rows.last?.content == .agent("What should come first?") }
        guard case .user(let lines) = chat.transcript.rows.first?.content else { throw TimedOut(what: "the message") }
        #expect(lines.map(\.label) == ["brief›", "you›"] && lines.last?.text == "What can you do?")
        chat.close()

        let settings = ProjectForm("demo", on: mac)
        await settings.load()
        settings.setup.git[1].level = "off"
        settings.notes[""] = "Shoes only"
        #expect(await settings.save(note: nil))
        #expect(settings.setup.git[1].level == "off" && settings.setup.notes.count == 2)
        #expect(await settings.save() == "demo")
        #expect(settings.setup.git.map(\.level) == ["allowed", "off", "ask", "ask", "off", "off"] && !settings.isChanged)

        let pipeline = PipelineForm(mac.library.pipelines[0], on: mac)
        await pipeline.load()
        #expect(pipeline.obstacle == nil && !pipeline.isChanged)
        pipeline.addStep()
        #expect(await pipeline.save())
        #expect(mac.library.pipelines[0].graph.steps.count == 6)
    }

    /// What the pictures of every screen are taken from.
    @Test func theFullOneHasWhatIsRare() async throws {
        let app = try await demo(isFull: true)
        let mac = try #require(app.mac)
        try await eventually("the lists") { mac.isCurrent }
        let needs = Dictionary(grouping: mac.inbox.needsYou, by: \.taskId)
        for id in ["speed", "gifts", "banner", "stock", "lead-blog", ""] { #expect(needs[id] != nil, "\(id)") }
        #expect(mac.inbox.unreadable == 0 && mac.projects.count == 3)
        #expect(mac.tasks["speed"]?.planToApprove != nil && TaskModel(id: "gifts", on: mac).stops.first?.canSkip == true)
        #expect(TaskModel(id: "newsletter", on: mac).canLeaveLine)
        #expect(try await mac.archivedTasks().map(\.id) == ["logo"])

        let blog = ProjectForm("blog", on: mac)
        await blog.load()
        let text = try #require(blog.setup.outside.first)
        let action = try #require(mac.projects.first { $0.id == "blog" }?.actions.first)
        let plan = try #require(mac.tasks["speed"]?.planToApprove)
        let kinds: [(Approval.Kind, String)] = [
            (.trust(text, project: "blog"), "lead-blog"), (.action(action, project: "blog"), "lead-blog"), (.plan(plan), "speed"), (.resume, "banner"),
        ]
        for (kind, task) in kinds {
            let sheet = DecisionModel(.approval(Approval(kind, of: task)), on: mac)
            await sheet.load()
            #expect(sheet.content != nil)
        }
        let search = TaskModel(id: "search", on: mac)
        await search.open()
        try await eventually("the steps") { search.transcript.todo?.items.count == 4 }
        try await search.readSubagents()
        #expect(search.subagents.count == 2)
    }

    @Test func showsOneOfEverythingAndTakesEveryAnswer() async throws {
        let app = try await demo()
        let mac = try #require(app.mac)
        #expect(app.isDemo && app.macs.isEmpty)
        try await eventually("the lists") { mac.isCurrent }
        #expect(mac.badge == "Relayed · 38 ms")
        #expect(mac.inbox.needsYou.map(\.taskId) == ["delivery", "passkeys", "images", "checkout", "sizes"])
        #expect(mac.inbox.running.map(\.id) == ["search"])
        #expect(mac.inbox.review.map(\.id) == ["typo"])
        #expect(mac.inbox.unreadable == 0 && mac.projects.count == 1)

        for entry in mac.inbox.needsYou {
            switch entry.need {
            case .question(let card):
                var form = QuestionForm(card)
                form.pick(1, of: 0)
                try await mac.answer(form)
            case .planPrompt(let card), .prompt(let card):
                let choice = try #require(card.choices.first { $0.phoneAnswer != nil })
                let kind: Approval.Kind =
                    card.isPlan ? .claudePlan(card: card.id, choice: choice, auto: true) : .prompt(card: card.id, choice: choice)
                let sheet = DecisionModel(.approval(Approval(kind, of: card.taskId)), on: mac)
                await sheet.load()
                sheet.hasSeenEnd = true
                await sheet.approve()
                #expect(sheet.phase == .done)
            case .gate(let gate):
                let sheet = DecisionModel(.gate(gate), on: mac)
                await sheet.load()
                sheet.hasSeenEnd = true
                sheet.pick("Release")
                await sheet.review(accept: true)
                #expect(sheet.phase == .done)
            case .prepared:
                let sheet = DecisionModel(.approval(Approval(.start, of: entry.taskId)), on: mac)
                await sheet.load()
                sheet.hasSeenEnd = true
                await sheet.approve()
                #expect(sheet.phase == .done)
            default: Issue.record("not in the demo")
            }
        }
        try await eventually("nothing waits") { mac.inbox.needsYou.isEmpty }
        await app.leaveDemo()
        #expect(app.mac == nil)
    }

    @Test func everyTaskOpens() async throws {
        let app = try await demo()
        let mac = try #require(app.mac)
        try await eventually("the lists") { mac.isCurrent }
        #expect(mac.tasks.count == 12)
        for id in mac.tasks.keys where !["checkout", "reviews", "sizes"].contains(id) {
            let task = TaskModel(id: id, on: mac)
            await task.open()
            try await eventually("the history of \(id)") { !task.transcript.rows.isEmpty }
            task.close()
        }
        let task = TaskModel(id: "test", on: mac)
        await task.open()
        try await eventually("the handoff") { task.transcript.rows.contains { if case .handoff = $0.content { true } else { false } } }
        try await eventually("the run") { !task.runs.isEmpty }
        let rows = task.transcript.rows.count
        task.text = "hello"
        await task.send()
        try await eventually("an answer") { task.transcript.rows.count == rows + 2 }

        let pipeline = TaskModel(id: "checkout", on: mac)
        await pipeline.open()
        try await eventually("the steps") { pipeline.steps.count == 2 }
        #expect(pipeline.pipeline?.steps.map(\.state) == [.done, .done, .review, .waiting, .waiting])
    }
}

@MainActor @Suite struct LockTests {
    private func app() async throws -> AppModel {
        let store = try Store(folder: .temporaryDirectory.appending(path: UUID().uuidString), secrets: MemorySecrets())
        return AppModel(
            services: AppServices(
                store: store, keyring: Keyring(secrets: MemorySecrets(), maker: SoftwareKeys { _ in }), addresses: Addresses(relay: "ws://none", push: nil),
                biometrics: AppServices.Biometrics(isReady: { true }, enrollment: { nil }, confirm: { _ in }), version: "1"))
    }

    @Test func locksBeforeAnythingIsShownAgain() async throws {
        let app = try await app()
        await app.load()
        app.left(at: .now - 100)
        app.returned()
        #expect(!app.isLocked)
        await app.setLock(true)
        app.left(at: .now - 30)
        app.returned()
        #expect(!app.isLocked)
        // It counts from the first moment away.
        app.left(at: .now - 100)
        app.left()
        app.returned()
        #expect(app.isLocked)
        await app.unlock()
        #expect(!app.isLocked)
    }

    @Test func theToolCallsOfAnOrchestratorAreASetting() async throws {
        let app = try await app()
        await app.load()
        #expect(!app.showsToolCalls)
        await app.setShowsToolCalls(true)
        await app.showDemo()
        #expect(app.mac?.showsToolCalls == true)
        let lead = TaskModel(id: "lead-demo", on: try #require(app.mac))
        await lead.open()
        try await eventually("the call") { lead.task?.crewLeadOf != nil && lead.rows.contains { if case .tool = $0.content { true } else { false } } }
        await app.setShowsToolCalls(false)
        #expect(!lead.rows.isEmpty)
        #expect(!lead.rows.contains { if case .tool = $0.content { true } else { false } })
        await app.setShowsToolCalls(true)

        // The next start knows it.
        let next = AppModel(services: app.services)
        await next.load()
        #expect(next.showsToolCalls)
    }

    @Test func aNameFitsWhatTheMacTakes() async throws {
        let pairing = PairingModel(services: try await app().services, name: " " + String(repeating: "👩‍👩‍👧‍👦", count: 10))
        #expect(pairing.trimmedName == String(repeating: "👩‍👩‍👧‍👦", count: 3))
    }
}
