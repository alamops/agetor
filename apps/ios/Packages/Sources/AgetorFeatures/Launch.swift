import AgetorCrypto
import AgetorModels

/// Who works on something, and how: the account, its model, the effort, the mode and the speed.
public struct Launch: Sendable, Equatable {
    public private(set) var harness: String
    public private(set) var model: String?
    public var effort: String?
    public var mode: String?
    public var speed: Speed

    public init(harness: String, model: String? = nil, effort: String? = nil, mode: String? = nil, speed: Speed = .off) {
        (self.harness, self.model, self.effort, self.mode, self.speed) = (harness, model, effort, mode, speed)
    }

    /// What a new task starts with. Nil when no account can be used.
    public init?(_ options: LaunchOptions) {
        guard let first = options.harness(options.defaultHarness) ?? options.usable.first else { return nil }
        self.init(harness: first.id)
        choose(first)
    }

    public init(of task: BoardTask) { self.init(harness: task.agent, model: task.model, effort: task.effort, mode: task.mode, speed: task.speed) }
    public init(of agent: SavedAgent) { self.init(harness: agent.harness, model: agent.model, effort: agent.effort, mode: agent.mode, speed: agent.speed) }

    /// An account of another kind starts with what it does by itself, because its models are others. One of the same kind as `current` goes
    /// on with what was chosen.
    public mutating func choose(_ harness: LaunchHarness, insteadOf current: LaunchHarness? = nil) {
        self.harness = harness.id
        guard harness.kind != current?.kind || !harness.models.contains(where: { $0.id == model }) else { return }
        mode = harness.defaultMode
        choose(model: harness.defaultModel, of: harness)
    }

    /// The effort and the speed stay when the model has them.
    public mutating func choose(model id: String, of harness: LaunchHarness) {
        model = id
        let model = harness.models.first { $0.id == id }
        if effort.map({ effort in model?.efforts.contains { $0.id == effort } != true }) ?? true { effort = model?.defaultEffort }
        if model?.speeds.contains(where: { $0.id == speed.rawValue }) != true { speed = .off }
    }

    var fields: JSONObject {
        [
            "agent": .string(harness), "model": JSONValue(model), "effort": JSONValue(effort), "mode": JSONValue(mode), "speed": .string(speed.rawValue),
        ]
    }
}

extension LaunchOptions {
    public func harness(_ id: String?) -> LaunchHarness? { harnesses.first { $0.id == id } }

    /// An account and a model by their names, for a line of text.
    public func line(_ harness: String, _ model: String?) -> String {
        let known = self.harness(harness)
        let name = model.map { id in known?.models.first { $0.id == id }?.label ?? id }
        return [known?.label ?? harness, name].compactMap { $0?.oneLine }.joined(separator: " · ")
    }

    public var usable: [LaunchHarness] { harnesses.filter(\.enabled) }
}

extension LaunchHarness {
    /// Its name, and its account when there are two of a kind.
    public var line: String { [label, version.map { "version \($0)" }, account].compactMap(\.self).joined(separator: " · ") }

    /// What keeps it from working, or nil.
    public var obstacle: String? {
        if !installed { return problem ?? "Not installed on this computer" }
        if loggedIn == false { return "Signed out. Sign in on the computer." }
        return problem
    }
}
