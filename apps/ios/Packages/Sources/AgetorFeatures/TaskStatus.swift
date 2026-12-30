import AgetorModels
import Foundation

/// One status for the whole task, by the rules of `taskPanelStatus` (`src/mainview/lib/task-panel-view.ts`).
public enum TaskStatus: Sendable, Equatable {
    case archived, waiting, running(since: Date?), queued, blocked, review, done, failed, stopped, notStarted, backlog, ready

    /// `last`: the newest run, which only an open task knows.
    public init(_ task: BoardTask, last run: TaskRun? = nil) {
        self =
            if task.archivedAt != nil {
                .archived
            } else if task.pendingInteractionCount > 0 {
                .waiting
            } else if run?.status == .running || task.column == .running {
                .running(since: run?.status == .running ? run.map { Date(milliseconds: $0.startedAt) } : nil)
            } else if task.crewQueuedAt != nil {
                .queued
            } else {
                switch task.column {
                case .blocked: .blocked
                case .review: .review
                case .done: .done
                default:
                    switch run?.status {
                    case .failed, .orphaned: .failed
                    case .cancelled: .stopped
                    default:
                        if task.column == .backlog { run == nil && task.runId == nil ? .notStarted : .backlog } else { .ready }
                    }
                }
            }
    }

    public var label: String {
        switch self {
        case .archived: "Archived"
        case .waiting: "Waiting for you"
        case .running: "Running"
        case .queued: "Waiting in line"
        case .blocked: "Blocked"
        case .review: "Ready for review"
        case .done: "Done"
        case .failed: "Last run failed"
        case .stopped: "Stopped"
        case .notStarted: "Not started"
        case .backlog: "Backlog"
        case .ready: "Ready"
        }
    }
}

extension Date {
    init(milliseconds: Int64) { self.init(timeIntervalSince1970: Double(milliseconds) / 1000) }
}

extension BoardTask {
    /// A task of its own on the board: not a pipeline's hidden step or helper, and not a project's orchestrator.
    public var isOnBoard: Bool { archivedAt == nil && pipelineParentId == nil && crewLeadOf == nil }

    public var isPipeline: Bool { pipelineId != nil }

    /// The last part of the folder's path, on any system.
    public var folderName: String { workdir.split(whereSeparator: { $0 == "/" || $0 == "\\" }).last.map(String.init) ?? workdir }
}

/// The board, column by column, without what is archived.
public struct Board: Sendable, Equatable {
    public struct Column: Sendable, Equatable, Identifiable {
        public let id: ColumnId
        public let tasks: [BoardTask]

        public var title: String {
            switch id {
            case .backlog: "Backlog"
            case .ready: "Ready"
            case .running: "Running"
            case .blocked: "Blocked"
            case .review: "Review"
            case .done: "Done"
            case .unknown(let name): name.capitalized
            }
        }
    }

    public let columns: [Column]

    /// `filter` is looked for in the titles, whatever the case or the accents. With a project, only its tasks.
    public init(_ tasks: some Sequence<BoardTask>, of project: String? = nil, filter: String = "") {
        let words = filter.trimmingCharacters(in: .whitespacesAndNewlines)
        let shown = tasks.filter {
            $0.isOnBoard && (project == nil || $0.crewId == project) && (words.isEmpty || $0.title.range(of: words, options: [.caseInsensitive, .diacriticInsensitive]) != nil)
        }
        let groups = Dictionary(grouping: shown, by: \.column)
        let known: [ColumnId] = [.backlog, .ready, .running, .blocked, .review, .done]
        let others = groups.keys.filter { !known.contains($0) }.sorted { $0.rawValue < $1.rawValue }
        columns = (known + others).map { id in
            Column(id: id, tasks: (groups[id] ?? []).sorted { ($0.updatedAt, $0.id) > ($1.updatedAt, $1.id) })
        }
    }
}
