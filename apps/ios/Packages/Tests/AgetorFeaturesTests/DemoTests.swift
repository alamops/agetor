import AgetorCrypto
import AgetorModels
import AgetorSession
import AgetorStore
import Foundation
import Testing

@testable import AgetorFeatures

@MainActor @Suite struct DemoTests {
    private func demo() async throws -> AppModel {
        let store = try Store(folder: .temporaryDirectory.appending(path: UUID().uuidString), secrets: MemorySecrets())
        let biometrics = AppServices.Biometrics(isReady: { false }, enrollment: { nil }, confirm: { _ in throw ApprovalError.unavailable })
        let app = AppModel(
            services: AppServices(
                store: store, keyring: Keyring(secrets: MemorySecrets(), maker: SoftwareKeys { _ in }), addresses: Addresses(relay: "ws://none", push: nil),
                biometrics: biometrics, version: "1"))
        await app.load()
        await app.becameActive()
        await app.showDemo()
        return app
    }

    @Test func showsOneOfEverythingAndTakesEveryAnswer() async throws {
        let app = try await demo()
        let mac = try #require(app.mac)
        #expect(app.isDemo && app.macs.isEmpty)
        try await eventually("the lists") { mac.isCurrent }
        #expect(mac.badge == "Relayed · 38 ms")
        #expect(mac.inbox.needsYou.map(\.taskId) == ["delivery", "passkeys", "images", "checkout"])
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
                await sheet.review(accept: true, comment: "")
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
        #expect(mac.tasks.count == 10)
        for id in mac.tasks.keys where !["checkout", "reviews"].contains(id) {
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
        #expect(pipeline.pipeline?.steps.map(\.state) == [.done, .done, .review, .waiting])
    }
}
