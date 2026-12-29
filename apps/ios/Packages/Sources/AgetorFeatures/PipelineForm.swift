import AgetorCrypto
import AgetorModels
import AgetorSession
import Foundation
import Observation

/// A pipeline as a list of steps that each say what comes after them. The desktop draws the same graph on a canvas.
@MainActor @Observable public final class PipelineForm {
    public struct Step: Sendable, Equatable, Identifiable {
        public let id: String
        public var name: String
        /// The user looks at the work here, and no agent runs.
        public var isReview: Bool
        /// The Agent that does it.
        public var agent: String?
        public var instructions: String
        /// The Agents that it may give work to, and how many of them at most.
        public var helpers: [String]
        public var cap: Int64?
        public var browserOff: Bool
        /// Whether all the steps after it start, or the one that its agent chooses.
        public var startsAll: Bool
        /// Whether it waits for all the steps before it, or starts for each.
        public var waitsForAll: Bool
        /// As the Mac sent it, with what this app doesn't know.
        fileprivate var raw: JSONObject

        fileprivate init(_ setup: StepSetup, raw: JSONObject) {
            (id, name, agent, instructions) = (setup.id, setup.name, setup.agentProfileId, setup.instructions)
            isReview = setup.type == .human
            (helpers, cap) = (setup.subagents.profileIds, setup.subagents.cap)
            browserOff = setup.browserOff ?? false
            (startsAll, waitsForAll) = (setup.transition == .all, setup.join == .all)
            self.raw = raw
        }

        fileprivate init(name: String, agent: String?, x: Double, y: Double) {
            id = UUID().uuidString.lowercased()
            (self.name, self.agent) = (name, agent)
            (isReview, instructions, helpers, cap, browserOff, startsAll, waitsForAll) = (false, "", [], nil, false, false, false)
            raw = ["position": ["x": .number(x), "y": .number(y)]]
        }

        fileprivate var json: JSONValue {
            var json = raw
            json["id"] = .string(id)
            json["name"] = .string(name.trimmingCharacters(in: .whitespacesAndNewlines))
            json["type"] = isReview ? "human" : "agent"
            json["agentProfileId"] = isReview ? .null : JSONValue(agent)
            json["instructions"] = .string(instructions)
            json["subagents"] = isReview ? ["profileIds": [], "cap": .null] : ["profileIds": .array(helpers.map { .string($0) }), "cap": cap.map { JSONValue($0) } ?? .null]
            json["browserOff"] = browserOff && !isReview ? true : nil
            json["transition"] = startsAll ? "all" : "choose"
            json["join"] = waitsForAll && !isReview ? "all" : "any"
            return .object(json)
        }

        fileprivate var place: (x: Double, y: Double) { (raw["position"]?["x"]?.doubleValue ?? 0, raw["position"]?["y"]?.doubleValue ?? 0) }
    }

    /// The way from one step to another. Its label tells the agent when to take it.
    public struct Way: Sendable, Equatable, Identifiable {
        public let id: String
        public let from: String
        public let to: String
        public var label: String
        fileprivate var raw: JSONObject = [:]

        fileprivate var json: JSONValue {
            var json = raw
            for (name, value) in [("id", id), ("from", from), ("to", to), ("label", label)] { json[name] = .string(value) }
            return .object(json)
        }
    }

    /// Nil for a new one.
    public let pipeline: SavedPipeline?
    public var name = ""
    public var description = ""
    public var purpose = ""
    public var maxSteps: Int64 = 25
    public private(set) var steps: [Step] = []
    public private(set) var ways: [Way] = []
    /// The first step, and those that start side by side with it.
    public private(set) var start: String?
    public private(set) var startWith: Set<String> = []
    public private(set) var isRead: Bool
    public private(set) var isSending = false
    public private(set) var problem: Problem?

    public let mac: MacModel
    private var graph: JSONObject = [:]
    private var updatedAt: Int64?
    /// What a step lost when it became a review, in case that was a slip.
    @ObservationIgnored private var lost: [String: (ways: [Way], isStart: Bool, isAlong: Bool)] = [:]
    /// What it was when it was read.
    @ObservationIgnored private var before: JSONValue = .null
    @ObservationIgnored private var once = Once()

    public init(_ pipeline: SavedPipeline?, on mac: MacModel) {
        self.pipeline = pipeline
        self.mac = mac
        isRead = pipeline == nil
        before = body
    }

    public func load() async {
        async let library: Void = mac.library.read()
        do {
            if let pipeline, !isRead {
                let json = try await mac.client.call(.get("/pipelines/\(pipeline.id)")).json()
                try take(try SavedPipeline(json: json), json["graph"]?.objectValue ?? [:])
                isRead = true
            }
            problem = nil
        } catch { problem = Problem(error) }
        await library
    }

    private func take(_ saved: SavedPipeline, _ graph: JSONObject) throws {
        (name, description, purpose, maxSteps) = (saved.name, saved.description, saved.purpose ?? "", saved.maxSteps)
        self.graph = graph
        updatedAt = saved.updatedAt
        steps = zip(saved.graph.steps, graph["steps"]?.arrayValue ?? []).map { Step($0, raw: $1.objectValue ?? [:]) }
        ways = zip(saved.graph.edges, graph["edges"]?.arrayValue ?? []).map { Way(id: $0.id, from: $0.from, to: $0.to, label: $0.label, raw: $1.objectValue ?? [:]) }
        // Without a mark the first step is the one that nothing leads to.
        let unled = steps.filter { step in !ways.contains { $0.to == step.id } }
        start = saved.graph.startStepId ?? (unled.count == 1 ? unled[0].id : nil)
        startWith = Set(saved.graph.startWith ?? [])
        before = body
    }

    // MARK: Steps

    public func step(_ id: String) -> Step? { steps.first { $0.id == id } }

    public func change(_ step: Step) {
        guard let index = steps.firstIndex(where: { $0.id == step.id }) else { return }
        let was = steps[index].isReview
        steps[index] = step
        guard step.isReview != was else { return }
        guard step.isReview else {
            guard let lost = lost.removeValue(forKey: step.id) else { return }
            for way in lost.ways where self.step(way.from) != nil && !ways.contains(where: { $0.from == way.from && $0.to == way.to }) { ways.append(way) }
            if lost.isStart { startHere(step.id) } else if lost.isAlong { startAlong(step.id, true) }
            return
        }
        // A review ends what one step did, and nothing starts with it.
        let more = Array(ways.filter { $0.to == step.id }.dropFirst())
        lost[step.id] = (more, start == step.id, startWith.contains(step.id))
        ways.removeAll { way in more.contains { $0.id == way.id } }
        startWith.remove(step.id)
        if start == step.id { start = steps.first { !$0.isReview }?.id }
    }

    /// Adds a step after the last one that nothing follows, and gives its id.
    @discardableResult
    public func addStep(after id: String? = nil) -> String {
        let last = id.flatMap(step) ?? steps.last { step in !ways.contains { $0.from == step.id } } ?? steps.last
        let names = Set(steps.map { $0.name.lowercased() })
        let name = (steps.count + 1...steps.count + 101).lazy.map { "Step \($0)" }.first { !names.contains($0.lowercased()) } ?? "Step"
        let agent = last?.agent ?? steps.last { $0.agent != nil }?.agent ?? mac.library.agents.first?.id
        let place = last?.place ?? (x: 0, y: 0)
        let new = Step(name: name, agent: agent, x: last == nil ? 0 : place.x + 320, y: place.y)
        steps.append(new)
        if let last { connect(last.id, to: new.id) } else { start = new.id }
        return new.id
    }

    /// Removes a step. What led to it leads to what came after it, when that was one step.
    public func remove(_ id: String) {
        let before = ways.filter { $0.to == id }
        let after = ways.filter { $0.from == id }
        ways.removeAll { $0.to == id || $0.from == id }
        steps.removeAll { $0.id == id }
        startWith.remove(id)
        if after.count == 1 { for way in before where way.from != after[0].to { connect(way.from, to: after[0].to, label: way.label) } }
        guard start == id else { return }
        start = after.first.map(\.to).flatMap { next in step(next)?.isReview == false ? next : nil } ?? steps.first { !$0.isReview }?.id
        if let start { startWith.remove(start) }
    }

    public func move(from offsets: IndexSet, to offset: Int) {
        let moved = offsets.map { steps[$0] }
        let before = offsets.filter { $0 < offset }.count
        for index in offsets.reversed() { steps.remove(at: index) }
        steps.insert(contentsOf: moved, at: offset - before)
    }

    /// The names of the steps that lead to one.
    public func before(_ id: String) -> [String] { ways.filter { $0.to == id }.compactMap { step($0.from)?.name } }
    public func after(_ id: String) -> [Way] { ways.filter { $0.from == id } }

    /// The steps that one can lead to besides those it does. A review follows one step alone, and never another review.
    public func others(after id: String) -> [Step] { steps.filter { mayConnect(id, to: $0.id) } }

    private func mayConnect(_ from: String, to: String) -> Bool {
        guard from != to, !ways.contains(where: { $0.from == from && $0.to == to }) else { return false }
        return step(to)?.isReview != true || (step(from)?.isReview != true && !ways.contains { $0.to == to })
    }

    public func connect(_ from: String, to: String, label: String = "") {
        guard mayConnect(from, to: to) else { return }
        ways.append(Way(id: UUID().uuidString.lowercased(), from: from, to: to, label: label))
    }

    public func disconnect(_ way: Way) { ways.removeAll { $0.id == way.id } }

    public func label(_ way: Way, _ text: String) {
        if let index = ways.firstIndex(where: { $0.id == way.id }) { ways[index].label = text }
    }

    public func startHere(_ id: String) {
        guard step(id)?.isReview == false else { return }
        start = id
        startWith.remove(id)
    }

    public func startAlong(_ id: String, _ on: Bool) {
        guard step(id)?.isReview == false, id != start else { return }
        if on { startWith.insert(id) } else { startWith.remove(id) }
    }

    // MARK: Saving

    /// What is missing, or nil. The Mac checks the rest.
    public var obstacle: String? {
        if name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { return "Give it a name." }
        if steps.isEmpty { return "Add a step." }
        if start == nil { return "Say which step is the first one." }
        if steps.contains(where: { $0.name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }) { return "Give every step a name." }
        if let step = steps.first(where: { !$0.isReview && $0.agent == nil }) { return "Choose who does “\(step.name.oneLine)”." }
        if let step = steps.first(where: { step in step.isReview && !ways.contains { $0.to == step.id } }) { return "Say which step your review “\(step.name.oneLine)” follows." }
        if let way = ways.first(where: { step($0.from)?.isReview == true && step($0.to)?.isReview == true }), let (one, other) = step(way.from).flatMap({ one in step(way.to).map { (one, $0) } }) {
            return "Put a step between your reviews “\(one.name.oneLine)” and “\(other.name.oneLine)”."
        }
        return nil
    }

    public var isChanged: Bool { body != before }
    public var canSave: Bool { isRead && obstacle == nil && !isSending && mac.isConnected }

    private var body: JSONValue {
        var graph = graph
        graph["steps"] = .array(steps.map(\.json))
        graph["edges"] = .array(ways.map(\.json))
        graph["startStepId"] = JSONValue(start)
        // In the order of the list, so that the same setup is the same text.
        let along = steps.map(\.id).filter(startWith.contains)
        graph["startWith"] = along.isEmpty ? nil : .array(along.map { .string($0) })
        return [
            "name": .string(name.trimmingCharacters(in: .whitespacesAndNewlines)), "description": .string(description), "purpose": .string(purpose),
            "graph": .object(graph), "maxSteps": JSONValue(maxSteps),
        ]
    }

    public func save() async -> Bool {
        guard canSave else { return false }
        isSending = true
        problem = nil
        defer { isSending = false }
        do throws(Problem) {
            if let pipeline {
                try await checkUnchanged(pipeline.id)
                try await mac.library.change(once.again(.change(.patch, "/pipelines/\(pipeline.id)", body: body)))
            } else {
                try await mac.library.change(once.again(.change(.post, "/pipelines", body: body)))
            }
            once.settle()
            return true
        } catch {
            once.settle(error)
            problem = error.text == nil ? nil : error
            return false
        }
    }

    /// The graph is saved whole, so what somebody drew on the Mac meanwhile must not be lost.
    private func checkUnchanged(_ id: String) async throws(Problem) {
        do {
            let json = try await mac.client.call(.get("/pipelines/\(id)")).json()
            let fresh = try SavedPipeline(json: json)
            guard fresh.updatedAt != updatedAt else { return }
            // It may be there already, from a save whose answer was lost.
            let there = PipelineForm(fresh, on: mac)
            try there.take(fresh, json["graph"]?.objectValue ?? [:])
            guard there.body == body else { throw Problem.changedMeanwhile }
        } catch { throw Problem(error) }
    }
}
