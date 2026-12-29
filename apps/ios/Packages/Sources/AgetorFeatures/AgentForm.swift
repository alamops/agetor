import AgetorCrypto
import AgetorModels
import AgetorSession
import Foundation
import Observation

/// An Agent: an account and a model with instructions of their own, by a name.
@MainActor @Observable public final class AgentForm {
    /// Nil for a new one.
    public let agent: SavedAgent?
    public var name = ""
    public var purpose = ""
    public var instructions = ""
    public var skills: [String] = []
    public var browserOff = false
    public var launch: Launch?
    public private(set) var isSending = false
    public private(set) var problem: Problem?

    public let mac: MacModel
    @ObservationIgnored private var once = Once()

    public init(_ agent: SavedAgent?, on mac: MacModel) {
        self.agent = agent
        self.mac = mac
        guard let agent else { return }
        (name, purpose, instructions, skills) = (agent.name, agent.purpose ?? "", agent.instructions, agent.skills)
        browserOff = agent.browserOff ?? false
        launch = Launch(of: agent)
    }

    public func load() async {
        await mac.library.read()
        problem = mac.library.problem
        launch = launch ?? mac.library.options.flatMap { Launch($0) }
    }

    private var trimmed: String { name.trimmingCharacters(in: .whitespacesAndNewlines) }
    public var canSave: Bool { !trimmed.isEmpty && launch != nil && !isSending && mac.isConnected }

    public func save() async -> Bool {
        guard canSave, let launch else { return false }
        isSending = true
        problem = nil
        defer { isSending = false }
        var body: JSONObject = [
            "name": .string(trimmed), "purpose": .string(purpose), "instructions": .string(instructions), "skills": .array(skills.map { .string($0) }),
            "browserOff": .bool(browserOff),
        ]
        for field in launch.fields.entries { body[field.key == "agent" ? "harness" : field.key] = field.value }
        do throws(Problem) {
            if let agent {
                try await checkUnchanged(agent)
                try await mac.library.change(once.again(.change(.patch, "/agent-profiles/\(agent.id)", body: .object(body))))
            } else {
                try await mac.library.change(once.again(.change(.post, "/agent-profiles", body: .object(body))))
            }
            once.settle()
            return true
        } catch {
            once.settle(error)
            problem = error.text == nil ? nil : error
            return false
        }
    }

    /// All of it is saved, so what somebody wrote on the Mac meanwhile must not be lost.
    private func checkUnchanged(_ agent: SavedAgent) async throws(Problem) {
        do {
            let fresh = try SavedAgent(json: try await mac.client.call(.get("/agent-profiles/\(agent.id)")).json())
            guard fresh.updatedAt == agent.updatedAt else { throw Problem.changedMeanwhile }
        } catch { throw Problem(error) }
    }
}

extension Problem {
    static let changedMeanwhile = Problem.refused(
        code: "", message: "it was changed on your computer meanwhile. Close this, open it again, and make your change once more")
}
