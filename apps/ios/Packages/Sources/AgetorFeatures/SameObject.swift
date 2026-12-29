/// Two of these are equal when they are the same object, so that a screen's place can hold one.
public protocol SameObject: AnyObject, Hashable {}

extension SameObject {
    public nonisolated static func == (one: Self, other: Self) -> Bool { one === other }
    public nonisolated func hash(into hasher: inout Hasher) { hasher.combine(ObjectIdentifier(self)) }
}

extension TaskForm: SameObject {}
extension ProjectForm: SameObject {}
extension PipelineForm: SameObject {}
extension AgentForm: SameObject {}
