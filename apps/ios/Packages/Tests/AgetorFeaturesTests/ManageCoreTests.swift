import AgetorCrypto
import AgetorModels
import AgetorSession
import AgetorStore
import Foundation
import Testing

@testable import AgetorFeatures

private let host = ProcessInfo.processInfo.environment["AGETOR_TEST_CORE"].flatMap(URL.init(string:))

/// The forms against a real Agetor core, which `src/bun/remote/it/companion-host.ts` starts: what they send is taken, and what they read
/// back is what they sent.
@MainActor @Suite(.enabled(if: host != nil), .serialized, .timeLimit(.minutes(1))) struct ManageCoreTests {
    @Test func makesAndChangesEverythingThatAPhoneMay() async throws {
        let info = try JSONValue(content: String(decoding: try await URLSession.shared.data(from: host!).0, as: UTF8.self))
        func bytes(_ json: JSONValue?, _ key: String) throws -> Bytes { try Bytes(hex: try #require(json?[key]?.stringValue)) }
        let folder = try #require(info["workdir"]?.stringValue)
        let relay = try #require(info["relay"]?.stringValue)
        let device = try #require(info["devices"]?.arrayValue?.first { $0["level"] == "configure" })
        let core = try bytes(info, "corePub")
        let key = try bytes(device, "approveSecret")
        let link = MacLink(
            mac: PairedMac(
                deviceId: try bytes(device, "id"), corePublicKey: core, linkSecret: try bytes(device, "linkSecret"),
                sessionKey: try MemoryKey(rawValue: try bytes(device, "sessionSecret"))), relays: { [relay] }, dialer: WebSocketDialer())
        let mac = MacModel(
            record: MacRecord(deviceId: try bytes(device, "id"), name: "Core", corePublicKey: core, level: .configure, enrollment: nil), client: link,
            store: try Store(folder: .temporaryDirectory.appending(path: UUID().uuidString), secrets: MemorySecrets()), signer: { _ in try MemoryKey(rawValue: key) })
        await mac.open()
        try await eventually("the lists") { mac.isCurrent }

        let listing = try await mac.library.browse(folder)
        #expect(listing.path.hasSuffix(folder.split(separator: "/").last!) && listing.parent != nil)
        try await mac.library.add(folder: folder)
        #expect(mac.library.problem == nil && mac.library.folders.contains { $0.path == folder })

        let agent = AgentForm(nil, on: mac)
        await agent.load()
        agent.name = "Phone builder"
        agent.launch = Launch(harness: "claude-code", model: "opus", mode: "auto")
        agent.instructions = "Be brief"
        #expect(await agent.save(), "\(String(describing: agent.problem))")
        let builder = try #require(mac.library.agents.first { $0.name == "Phone builder" })

        let pipeline = PipelineForm(nil, on: mac)
        await pipeline.load()
        pipeline.name = "Phone pipeline"
        let first = pipeline.addStep()
        var review = try #require(pipeline.step(pipeline.addStep()))
        review.isReview = true
        pipeline.change(review)
        var build = try #require(pipeline.step(first))
        build.agent = builder.id
        build.helpers = [builder.id]
        pipeline.change(build)
        #expect(await pipeline.save(), "\(String(describing: pipeline.problem))")
        let saved = PipelineForm(mac.library.pipelines.first { $0.name == "Phone pipeline" }, on: mac)
        await saved.load()
        #expect(saved.steps.map(\.isReview) == [false, true] && saved.start == first && saved.after(first).map(\.to) == [review.id] && !saved.isChanged)
        saved.maxSteps = 9
        #expect(await saved.save(), "\(String(describing: saved.problem))")

        let new = ProjectForm(nil, on: mac)
        await new.load()
        new.setup.name = "From the phone"
        new.setup.folders = [ProjectFolder(path: folder)]
        new.setup.pipelines = [ProjectPipeline(pipelineId: try #require(saved.pipeline?.id), leadReviews: false)]
        let id = try #require(await new.save(), "\(String(describing: new.problem))")
        let project = ProjectForm(id, on: mac)
        await project.load()
        #expect(project.setup.git.count > 3 && project.setup.followChoices.count == 3 && project.setup.pipelines.count == 1)
        project.setup.maxParallel = 2
        project.setup.autonomy = .run
        project.setup.git[0].level = "off"
        #expect(await project.save() == id, "\(String(describing: project.problem))")
        #expect(project.setup.maxParallel == 2 && project.setup.git[0].level == "off" && project.setup.autonomy == .run)
        project.notes[""] = "Prices are in cents"
        #expect(await project.save(note: nil))
        #expect(project.setup.notes.map(\.text) == ["Prices are in cents"] && project.setup.notes.first?.byLead == false)
        let lead = try await mac.openLead(of: id)
        try await eventually("the chat") { mac.lead(of: id)?.id == lead }

        // What the orchestrator says comes by itself, from its first message on.
        let chat = TaskModel(id: lead, on: mac)
        await chat.open()
        try await eventually("the empty chat") { chat.task != nil && chat.obstacle == nil }
        for count in 1...2 {
            chat.text = "Message \(count)"
            await chat.send()
            #expect(chat.problem == nil && chat.text.isEmpty)
            try await eventually("answer \(count)") { chat.transcript.rows.contains { $0.content == .output("fake response to: Message \(count)") } }
        }
        // The user locks the phone while they wait, with the chat open.
        chat.text = "Message 3"
        await chat.send()
        await mac.close(finishing: .zero)
        await mac.open()
        try await eventually("answer 3") { chat.transcript.rows.contains { $0.content == .output("fake response to: Message 3") } }
        chat.close()

        let form = TaskForm(on: mac, project: id)
        await form.load()
        try await eventually("the folders") { form.setup != nil }
        form.launch = Launch(harness: "claude-code", model: "opus", mode: "auto")
        form.prompt = "Say hello"
        form.hasCopy = false
        let taskId = try #require(await form.save(), "\(String(describing: form.problem))")
        try await eventually("the task") { mac.tasks[taskId] != nil }
        let edit = TaskForm(on: mac, editing: mac.tasks[taskId])
        await edit.load()
        edit.title = "Say hello twice"
        #expect(await edit.save() == taskId, "\(String(describing: edit.problem))")

        let task = TaskModel(id: taskId, on: mac)
        try await eventually("the new title") { mac.tasks[taskId]?.title == "Say hello twice" }
        #expect(task.canRun && task.canEdit)
        await task.run()
        #expect(task.problem == nil)
        try await eventually("its end") { mac.tasks[taskId]?.column == .review }
        await task.markDone()
        try await eventually("done") { mac.tasks[taskId]?.column == .done }
        await task.archive()
        #expect(task.problem == nil)
        #expect(try await mac.archivedTasks().contains { $0.id == taskId })
        await task.unarchive()
        try await eventually("the board") { mac.tasks[taskId]?.archivedAt == nil && mac.tasks[taskId] != nil }
        await task.delete()
        #expect(task.isDeleted, "\(String(describing: task.problem))")

        let account = try #require(mac.library.options?.harness("claude-code"))
        #expect(!account.models.isEmpty && !account.modes.isEmpty)
        let gemini = try #require(mac.library.options?.harness("gemini"))
        try await mac.library.turn(gemini, on: !gemini.enabled)
        #expect(mac.library.options?.harness("gemini")?.enabled == !gemini.enabled)
        try await mac.library.prefer(account)
        #expect(mac.library.options?.defaultHarness == "claude-code")

        await project.delete()
        #expect(project.isDeleted, "\(String(describing: project.problem))")
        await mac.close()
    }
}
