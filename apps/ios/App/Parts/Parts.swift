import AgetorFeatures
import AgetorModels
import AgetorSession
import SwiftUI
import UIKit

/// Something an agent wrote, set apart from what Agetor itself knows.
struct AgentBox<Content: View>: View {
    @ViewBuilder let content: Content

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Label("Agent wrote", systemImage: "quote.opening")
                .font(.caption.weight(.semibold))
                .foregroundStyle(.secondary)
            content
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(14)
        .background(Color.inset, in: .rect(cornerRadius: 16, style: .continuous))
        .overlay { RoundedRectangle(cornerRadius: 16, style: .continuous).strokeBorder(Color.hairline) }
        .accessibilityElement(children: .contain)
        .accessibilityLabel("Agent wrote")
    }
}

/// A button for something that takes a moment. It takes no second press meanwhile.
struct AsyncButton<Label: View>: View {
    var role: ButtonRole?
    /// It sends what stands in a text field, so what is being said into one is written down first.
    var sendsText: Bool
    let action: @MainActor () async -> Void
    @ViewBuilder let label: Label
    @State private var isBusy = false
    @Environment(Dictation.self) private var dictation: Dictation?

    init(role: ButtonRole? = nil, sendsText: Bool = false, action: @escaping @MainActor () async -> Void, @ViewBuilder label: () -> Label) {
        self.role = role
        self.sendsText = sendsText
        self.action = action
        self.label = label()
    }

    var body: some View {
        Button(role: role) {
            isBusy = true
            Task {
                var isWritten = true
                if sendsText, let dictation { isWritten = await dictation.finish() }
                if isWritten { await action() }
                isBusy = false
            }
        } label: {
            label.opacity(isBusy ? 0.3 : 1).overlay { if isBusy { ProgressView() } }
        }
        .disabled(isBusy)
    }
}

struct ProblemText: View {
    let problem: Problem?

    var body: some View {
        if let text = problem?.text {
            Label(text, systemImage: "exclamationmark.triangle")
                .font(.footnote)
                .foregroundStyle(Color.bad)
                .frame(maxWidth: .infinity, alignment: .leading)
        }
    }
}

struct ConnectionBadge: View {
    let mac: MacModel

    private var icon: String {
        switch mac.status {
        case .connected: "checkmark.circle.fill"
        case .connecting: "arrow.triangle.2.circlepath"
        case .macOffline: "moon.zzz"
        default: "exclamationmark.circle"
        }
    }

    var body: some View {
        Label(mac.badge, systemImage: icon)
            .labelStyle(.titleAndIcon)
            .font(.caption2)
            .foregroundStyle(.secondary)
            .lineLimit(1)
    }
}

/// The status in words and a sign. The color only repeats it.
struct StatusLabel: View {
    let status: TaskStatus
    @ScaledMetric(relativeTo: .caption) private var size = 12.0

    var body: some View {
        Label {
            Text(status.label).contentTransition(.opacity)
        } icon: {
            if case .running = status {
                Spinner().frame(width: size, height: size)
            } else {
                Image(systemName: status.icon).contentTransition(.symbolEffect(.replace))
            }
        }
        .labelStyle(.close)
        .font(.caption.weight(.semibold))
        .foregroundStyle(status.tone.ink)
    }
}

extension TaskStatus {
    var icon: String {
        switch self {
        case .waiting: "hand.raised.fill"
        case .running: "play.fill"
        case .queued: "hourglass"
        case .blocked: "exclamationmark.octagon.fill"
        case .review: "eye.fill"
        case .done: "checkmark.circle.fill"
        case .failed: "xmark.circle.fill"
        case .stopped: "stop.circle"
        case .archived: "archivebox"
        case .notStarted, .backlog, .ready: "circle.dashed"
        }
    }

    var tone: Tone {
        switch self {
        case .waiting: .asks
        case .running: .works
        case .review: .shows
        case .done: .good
        case .blocked, .failed: .bad
        case .queued, .stopped, .archived, .notStarted, .backlog, .ready: .quiet
        }
    }
}

/// An icon right beside its words. A list gives the icon a column of its own, which leaves a gap in a line of small text.
struct CloseLabelStyle: LabelStyle {
    func makeBody(configuration: Configuration) -> some View {
        HStack(spacing: 4) {
            configuration.icon
            configuration.title
        }
    }
}

extension LabelStyle where Self == CloseLabelStyle {
    static var close: CloseLabelStyle { CloseLabelStyle() }
}

/// What Agetor knows of a task: whose it is, who works on it, and whether it asks before it acts.
struct FactsView: View {
    let task: BoardTask
    let mac: MacModel
    var showsBranch = false
    /// What a decision's content says of it, which counts more than the board.
    var mode: String?
    var projectName: String?

    private var harness: String {
        let name = task.phone?.harness ?? task.agentProfile?.harnessLabel ?? task.agent
        let model = task.phone?.model ?? task.model
        return model.map { "\(name), \($0)" } ?? name
    }

    private var project: String {
        let name = projectName ?? mac.project(of: task)?.name
        // An orchestrator works in a folder of Agetor's own, which says nothing.
        if task.crewLeadOf != nil, let name { return name }
        let folder = task.folderName
        return name.map { $0 == folder ? $0 : "\($0) (\(folder))" } ?? folder
    }

    var body: some View {
        Grid(alignment: .leadingFirstTextBaseline, horizontalSpacing: 12, verticalSpacing: 6) {
            row("Project", project)
            if !task.isPipeline {
                row("Agent", harness)
                if let mode = mode ?? task.phone?.mode ?? task.mode {
                    GridRow {
                        title("Mode")
                        VStack(alignment: .leading, spacing: 2) {
                            Text(mode.visible)
                            if task.phone?.runsWithoutAsking == true {
                                Label("Acts without asking you", systemImage: "bolt.fill").labelStyle(.close).font(.caption).foregroundStyle(Color.asks)
                            }
                        }
                    }
                }
            }
            if showsBranch, let branch = task.checkoutBranch ?? task.branch { row("Branch", branch) }
        }
        .font(.subheadline)
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private func title(_ text: String) -> some View { Text(text).foregroundStyle(.secondary) }

    private func row(_ name: String, _ value: String) -> some View {
        GridRow {
            title(name)
            Text(value.visible)
        }
    }
}

/// A date as the time since then, read by the Mac's clock.
struct Ago: View {
    let date: Date
    let mac: MacModel

    var body: some View {
        TimelineView(.everyMinute) { _ in
            let age = mac.now.timeIntervalSince(date)
            Text(age < 60 ? "now" : (Date.now - age).formatted(.relative(presentation: .numeric, unitsStyle: .narrow)))
        }
    }
}

struct UnlockChip: View {
    let mac: MacModel

    var body: some View {
        if mac.isUnlocked, let until = mac.unlockedUntil {
            TimelineView(.everyMinute) { context in
                HStack(spacing: 8) {
                    Label("Unlocked · \(max(1, Int((until.timeIntervalSince(context.date) / 60).rounded(.up)))) min", systemImage: "lock.open")
                    AsyncButton { await mac.lock() } label: { Text("Lock now").fontWeight(.semibold) }
                }
                .font(.footnote)
                .padding(.horizontal, 12)
                .padding(.vertical, 6)
                .background(Tone.asks.light.opacity(0.2), in: .capsule)
            }
        }
    }
}

/// One of several things to pick from, for the label of a button.
struct PickLabel: View {
    let text: String
    var more: String?
    let isPicked: Bool
    /// Whether more than one may be picked.
    let several: Bool

    var body: some View {
        let shape = RoundedRectangle(cornerRadius: 15, style: .continuous)
        HStack(alignment: .firstTextBaseline, spacing: 11) {
            Image(systemName: several ? (isPicked ? "checkmark.square.fill" : "square") : (isPicked ? "checkmark.circle.fill" : "circle"))
                .font(.body.weight(.semibold))
                .contentTransition(.symbolEffect(.replace))
                .foregroundStyle(isPicked ? AnyShapeStyle(.tint) : AnyShapeStyle(.secondary))
            VStack(alignment: .leading, spacing: 2) {
                Text(text).fontWeight(isPicked ? .semibold : .regular)
                if let more, !more.isEmpty { Text(more).font(.footnote).foregroundStyle(.secondary) }
            }
            Spacer(minLength: 0)
        }
        .padding(.horizontal, 13)
        .padding(.vertical, 11)
        .background { shape.fill(Color.card).overlay { shape.fill(Color.accentColor.opacity(isPicked ? 0.13 : 0)) } }
        .overlay { shape.strokeBorder(isPicked ? Color.accentColor : Color.hairline, lineWidth: isPicked ? 1.5 : 1) }
        .contentShape(shape)
        .animation(.snappy(duration: 0.25), value: isPicked)
        .sensoryFeedback(.selection, trigger: isPicked)
    }
}
