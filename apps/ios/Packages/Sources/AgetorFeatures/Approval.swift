import AgetorCrypto
import AgetorModels
import AgetorSession

/// Something that a yes starts on the Mac, which takes the user's signature over exactly what the screen showed.
public struct Approval: Sendable, Equatable, Identifiable {
    public enum Kind: Sendable, Equatable {
        /// Claude's plan. `auto`: the task goes on without asking.
        case claudePlan(card: String, choice: PromptChoice, auto: Bool)
        case plan(TaskPlan)
        case editedPlan(TaskPlan, text: String)
        case prompt(card: String, choice: PromptChoice)
        case permission(card: String, option: PermissionOption)
        case action(ProjectAction, project: String)
        case resume
        /// A task that an orchestrator prepared, and that the project keeps for the user.
        case start
        /// A text from outside that the orchestrator read.
        case trust(OutsideText, project: String)
    }

    public let kind: Kind
    /// The task that acts, which can be a hidden step of a pipeline.
    public let taskId: String

    public init(_ kind: Kind, of taskId: String) {
        self.kind = kind
        self.taskId = taskId
    }

    public var id: String {
        switch kind {
        case .claudePlan(let card, let choice, _), .prompt(let card, let choice): "\(card)-\(choice.key)"
        case .permission(let card, let option): "\(card)-\(option.optionId)"
        case .plan(let plan): "plan-\(plan.id)"
        case .editedPlan(let plan, _): "edit-\(plan.id)"
        case .action(let action, _): "action-\(action.id)"
        case .resume: "resume-\(taskId)"
        case .start: "start-\(taskId)"
        case .trust(let text, _): "trust-\(text.id)"
        }
    }

    var target: DecisionTarget {
        switch kind {
        case .claudePlan(let card, _, let auto): .claudePlan(taskId: taskId, promptId: card, row: auto ? .auto : .manual)
        case .plan(let plan): .plan(taskId: taskId, planId: plan.id)
        case .editedPlan(let plan, let text): .planEdit(taskId: taskId, planId: plan.id, body: text)
        case .prompt(let card, _): .tmuxCard(taskId: taskId, promptId: card)
        case .permission(let card, _): .fxPermission(taskId: taskId, permissionId: card)
        case .action(let action, let project): .crewAction(taskId: taskId, crewId: project, actionId: action.id)
        case .resume: .fxResume(taskId: taskId)
        case .start: .taskStart(taskId: taskId)
        case .trust(let text, let project): .crewOutside(taskId: taskId, crewId: project, outsideId: text.id)
        }
    }

    var request: Request {
        switch kind {
        case .claudePlan(let card, let choice, _), .prompt(let card, let choice):
            .change(.post, "/tmux-prompts/\(card)/answer", body: ["key": .string(choice.key)])
        case .plan(let plan): .change(.post, "/tasks/\(taskId)/plans/\(plan.id)/approve")
        case .editedPlan(let plan, let text): .change(.patch, "/tasks/\(taskId)/plans/\(plan.id)", body: ["editedContent": .string(text)])
        case .permission(let card, let option): .change(.post, "/fx-permissions/\(card)/answer", body: ["optionId": .string(option.optionId)])
        case .action(let action, let project): .change(.post, "/crews/\(project)/actions/\(action.id)", body: ["allow": true])
        case .resume: .change(.post, "/tasks/\(taskId)/fx-resume")
        case .start: .change(.post, "/tasks/\(taskId)/start")
        case .trust(let text, let project): .change(.post, "/crews/\(project)/trust", body: ["ids": [.string(text.id)]])
        }
    }

    var decision: Decision {
        switch kind {
        case .claudePlan, .plan, .start: .approve
        case .editedPlan: .edit
        case .prompt, .permission, .action, .trust: .allowOnce
        case .resume: .resume
        }
    }

    /// What the button says.
    public var verb: String {
        switch kind {
        case .claudePlan(_, _, let auto): auto ? "Approve, and run without asking" : "Approve"
        case .plan: "Approve"
        case .editedPlan: "Save the plan"
        case .prompt(_, let choice): choice.label
        case .permission, .action: "Allow once"
        case .resume: "Go on"
        case .start: "Run it"
        case .trust: "Trust this text"
        }
    }

    /// What the Face ID prompt says before the name of the task.
    var reason: String {
        switch kind {
        case .claudePlan, .plan: "Approve the plan of"
        case .editedPlan: "Save the plan of"
        case .prompt, .permission, .action: "Allow this once for"
        case .resume: "Go on with"
        case .start: "Run"
        case .trust: "Trust a text for"
        }
    }

    /// What the phone must be allowed to do for it.
    func level(_ task: BoardTask?) -> RemoteLevel {
        switch kind {
        case .start, .trust: .operate
        default: raises(task) ? .operate : .respond
        }
    }

    /// Whether this lets a task act without asking from now on, which takes a phone that may operate, and the unlock window.
    func raises(_ task: BoardTask?) -> Bool {
        switch kind {
        case .claudePlan(_, _, let auto): auto
        case .plan: task?.phone?.planApproval == .operate
        default: false
        }
    }
}
