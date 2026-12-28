import AgetorFeatures
import AgetorModels
import SwiftUI

/// Where the user is in one window: which list, which task, and which sheet. The screens draw it in one column or two, so nothing here
/// changes when the window does.
@MainActor @Observable final class Place {
    enum Tab: String, CaseIterable, Identifiable {
        case inbox = "Inbox", board = "Board", projects = "Projects"
        var id: Self { self }
    }

    let mac: MacModel
    var tab = Tab.inbox
    /// The task that was chosen in the list, and the steps opened from it.
    var task: String? {
        didSet {
            if task != oldValue { steps = [] }
            if task != nil { column = .detail }
        }
    }
    /// What a window with room for one of them shows.
    var column = NavigationSplitViewColumn.sidebar
    var steps: [String] = []
    var sheet: DecisionSheet.Item?
    /// The row that each open task is scrolled to.
    @ObservationIgnored var positions: [String: Transcript.Row.ID] = [:]
    /// What the user filled in on a card and did not send yet, by the card's id.
    var forms: [String: QuestionForm] = [:]
    var reasons: [String: String] = [:]
    @ObservationIgnored private var models: [String: TaskModel] = [:]

    init(mac: MacModel) { self.mac = mac }

    /// The same one for as long as the window shows this Mac, with what was typed into it.
    func model(_ id: String) -> TaskModel {
        if let model = models[id] { return model }
        let model = TaskModel(id: id, on: mac)
        models[id] = model
        return model
    }

    func decide(_ subject: DecisionModel.Subject) { sheet = DecisionSheet.Item(model: DecisionModel(subject, on: mac)) }
}
