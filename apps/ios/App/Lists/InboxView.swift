import AgetorFeatures
import AgetorModels
import AgetorSession
import SwiftUI
import UIKit

/// The home screen: what needs the user, what runs, and what is ready for a look.
struct InboxView: View {
    let app: AppModel
    let place: Place

    /// When the list came on screen, for the way its cards come in.
    @State private var start = Date.now

    var body: some View {
        let mac = place.mac
        let inbox = mac.inbox
        let isEmpty = inbox.needsYou.isEmpty && inbox.running.isEmpty && inbox.review.isEmpty
        let says = app.isDemo ? nil : app.notifications
        // Over the list there is no room for both.
        let hasNotice = says?.shouldExplain == true || says?.areOff == true || mac.historyChanged || inbox.unreadable > 0
        TaskList(place: place) {
            if !isEmpty { Overview(inbox: inbox).bareRow(above: 10, below: 8).selectionDisabled().enters(0, since: start) }
            if let notifications = app.notifications, notifications.shouldExplain, !app.isDemo { NotificationOffer(notifications: notifications).bareRow().selectionDisabled() }
            if mac.historyChanged {
                Label("The activity log on your computer isn't the one this phone knew. If you didn't reset Agetor there, check which phones it lists.", systemImage: "exclamationmark.shield")
                    .font(.footnote)
                    .padding(16)
                    .card(.bad)
                    .bareRow()
                    .selectionDisabled()
            }
            if isEmpty, hasNotice { nothing.frame(maxWidth: .infinity).padding(.vertical, 36).bareRow().selectionDisabled() }
            if !inbox.needsYou.isEmpty {
                title("Needs you", inbox.needsYou.count, .asks)
                ForEach(Array(inbox.needsYou.enumerated()), id: \.element.id) { item in
                    need(item.element).bareRow().enters(item.offset + 1, since: start)
                }
            }
            section("Running", inbox.running, .works, after: inbox.needsYou.count)
            section("Ready for review", inbox.review, .shows, after: inbox.needsYou.count + inbox.running.count)
            if inbox.unreadable > 0 {
                Label("^[\(inbox.unreadable) more request](inflect: true) on your computer that this version of the app can't show.", systemImage: "desktopcomputer")
                    .font(.footnote)
                    .foregroundStyle(.secondary)
                    .bareRow(above: 14)
                    .selectionDisabled()
            }
            if let notifications = app.notifications, notifications.areOff, !app.isDemo {
                NotificationSwitch(notifications: notifications).bareRow(above: 14, below: 3).selectionDisabled()
                Text("You hear from your computer only while this app is open.").font(.footnote).foregroundStyle(.secondary).bareRow(above: 0).selectionDisabled()
            }
        }
        .cardList()
        .animation(.spring(duration: 0.45, bounce: 0.15), value: inbox.needsYou.map(\.id) + inbox.running.map(\.id) + inbox.review.map(\.id))
        .overlay { if isEmpty, !hasNotice { nothing } }
        .refreshable { await mac.refresh() }
    }

    private var nothing: some View {
        NothingToShow(mac: place.mac) {
            ContentUnavailableView {
                VStack(spacing: 18) {
                    Orbit().frame(width: 132).overlay { Image(systemName: "checkmark").font(.system(size: 34, weight: .bold)).foregroundStyle(Color.good) }
                    Text("Nothing needs you").font(.place)
                }
            } description: {
                Text("Your agents will show here when they do.")
            }
        }
    }

    @ViewBuilder private func need(_ entry: Inbox.Entry) -> some View {
        let mac = place.mac
        if case .action(let action, let project) = entry.need {
            ActionRow(entry: entry, action: action, project: project, place: place).selectionDisabled()
        } else if case .outside(_, let project) = entry.need {
            Button { place.panel = .outside(ProjectForm(project.id, on: mac)) } label: { NeedRow(entry: entry, mac: mac) }.buttonStyle(.press).selectionDisabled()
        } else {
            TaskLink(place: place, id: entry.taskId) { NeedRow(entry: entry, mac: mac, isChosen: $0) }.tag(entry.taskId)
        }
    }

    private func title(_ text: String, _ count: Int, _ tone: Tone) -> some View { PartTitle(text: text, count: count, tone: tone).bareRow(above: 16, below: 5).selectionDisabled() }

    @ViewBuilder private func section(_ name: String, _ tasks: [BoardTask], _ tone: Tone, after index: Int) -> some View {
        if !tasks.isEmpty {
            title(name, tasks.count, tone)
            ForEach(Array(tasks.enumerated()), id: \.element.id) { item in
                TaskLink(place: place, id: item.element.id) { TaskRow(task: item.element, mac: place.mac, isChosen: $0) }
                    .bareRow()
                    .tag(item.element.id)
                    .enters(index + item.offset + 1, since: start)
            }
        }
    }
}

/// The state of everything at a glance.
private struct Overview: View {
    let inbox: Inbox
    @Environment(\.dynamicTypeSize) private var size

    private var rest: String {
        [inbox.running.isEmpty ? nil : "\(inbox.running.count) running", inbox.review.isEmpty ? nil : "\(inbox.review.count) to review"].compactMap(\.self).joined(separator: ", ")
    }

    var body: some View {
        let asks = inbox.needsYou.count
        HStack(spacing: 16) {
            VStack(alignment: .leading, spacing: 5) {
                Text(asks == 0 ? "All agents have what they need" : asks == 1 ? "One thing needs you" : "\(asks) things need you")
                    .font(.title.weight(.bold).width(.expanded))
                    .contentTransition(.numericText())
                    .fixedSize(horizontal: false, vertical: true)
                if !rest.isEmpty { Text(rest).font(.subheadline.weight(.medium)).foregroundStyle(.secondary).contentTransition(.numericText()) }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            if !size.isAccessibilitySize {
                Orbit(asks: asks, works: inbox.running.count)
                    .frame(width: 112)
                    .overlay {
                        if asks > 0 {
                            Text("\(asks)").font(.system(size: 32, weight: .bold).width(.expanded).monospacedDigit()).foregroundStyle(Color.asks).contentTransition(.numericText())
                        } else {
                            Image(systemName: "checkmark").font(.system(size: 26, weight: .bold)).foregroundStyle(Color.good)
                        }
                    }
                    .accessibilityHidden(true)
            }
        }
        .accessibilityElement(children: .combine)
    }
}

/// A list whose rows are tasks. Beside the task that is open it shows which one that is, and the arrow keys go through it. On a phone it knows of no
/// choice: it would let go of it when the row moves, as after an answer, and take the task that is open off the screen with it.
struct TaskList<Rows: View>: View {
    @Bindable var place: Place
    @ViewBuilder let rows: Rows
    @Environment(\.isWide) private var isWide

    var body: some View {
        if isWide || ProcessInfo.processInfo.arguments.contains("-chosen-list") { List(selection: $place.chosen) { rows } } else { List { rows } }
    }
}

/// A row that opens a task.
struct TaskLink<Row: View>: View {
    let place: Place
    let id: String
    /// Whether the task is the one beside the list.
    @ViewBuilder let row: (Bool) -> Row
    @Environment(\.isWide) private var isWide

    var body: some View {
        // On a phone the list keeps no task open: it was left.
        let isOpen = isWide && place.task == id
        Button { place.task = id } label: {
            // The list turns the text of a chosen row white, for a dark row that these are not.
            row(isOpen).foregroundStyle(Color(.label), Color(.secondaryLabel), Color(.tertiaryLabel)).background { WithoutHalo().allowsHitTesting(false).accessibilityHidden(true) }
        }
            .buttonStyle(.press)
            .accessibilityAddTraits(isOpen ? .isSelected : [])
    }
}

/// With a keyboard, iPadOS draws a square ring around the cell of the chosen row, which has a round one of its own. `focusEffectDisabled` doesn't reach the cell.
private struct WithoutHalo: UIViewRepresentable {
    func makeUIView(context: Context) -> Finder {
        let view = Finder()
        view.isUserInteractionEnabled = false
        return view
    }

    func updateUIView(_ view: Finder, context: Context) { view.find() }

    final class Finder: UIView {
        override func didMoveToWindow() {
            super.didMoveToWindow()
            find()
        }

        func find() {
            var view = superview
            while let next = view, !(next is UICollectionViewCell) { view = next.superview }
            view?.focusEffect = nil
        }
    }
}

/// An empty list. What it says is true only once the Mac has sent its lists.
struct NothingToShow<Content: View>: View {
    let mac: MacModel
    @ViewBuilder let content: Content
    /// The first try begins a moment after the app is on screen.
    @State private var isLate = false

    var body: some View {
        if mac.isCurrent {
            content
        } else if mac.isConnected {
            Waiting(text: "Reading from your computer")
        } else if mac.status == .connecting || (mac.status == .stopped && !isLate) {
            Waiting(text: "Connecting to your computer").task {
                try? await Task.sleep(for: .seconds(1))
                if !Task.isCancelled { isLate = true }
            }
        } else {
            ContentUnavailableView(mac.badge, systemImage: "moon.zzz", description: Text("Open Agetor on your computer, and leave it awake."))
        }
    }
}

/// Says what notifications are for before iOS asks, because it asks only once.
private struct NotificationOffer: View {
    let notifications: Notifications

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            HStack(spacing: 12) {
                Tile(icon: "bell.badge.fill", look: .steel)
                Text("Know when an agent needs you").font(.headline)
            }
            Text("Agetor can tell you when a task asks a question, waits for your approval or stops. Your computer encrypts what it says, so only this phone can read it.")
                .font(.subheadline)
                .foregroundStyle(.secondary)
            VStack(spacing: 8) { buttons }
        }
        .padding(16)
        .card(.accent)
    }

    @ViewBuilder private var buttons: some View {
        AsyncButton { await notifications.allow() } label: { Text("Turn on notifications").frame(maxWidth: .infinity) }.buttonStyle(.main)
        AsyncButton { await notifications.notNow() } label: { Text("Not now").frame(maxWidth: .infinity) }.buttonStyle(.other)
    }
}

/// Turns them on: iOS asks if it never did, and otherwise only its Settings can.
struct NotificationSwitch: View {
    let notifications: Notifications
    @Environment(\.openURL) private var openURL

    var body: some View {
        AsyncButton {
            if notifications.permission == .notAsked {
                await notifications.allow()
            } else if let url = URL(string: UIApplication.openNotificationSettingsURLString) {
                openURL(url)
            }
        } label: {
            Label("Notifications are off. Turn them on", systemImage: "bell.slash")
        }
    }
}

private struct NeedRow: View {
    let entry: Inbox.Entry
    let mac: MacModel
    var isChosen = false
    @Environment(\.dynamicTypeSize) private var size

    private var icon: String {
        switch entry.need {
        case .question: "questionmark.bubble.fill"
        case .planPrompt, .plan: "list.bullet.clipboard.fill"
        case .prompt, .permission, .action: "hand.raised.fill"
        case .gate: "checkmark.seal.fill"
        case .blocked: "exclamationmark.octagon.fill"
        case .paused: "pause.fill"
        case .prepared: "play.fill"
        case .outside: "envelope.badge.shield.half.filled"
        }
    }

    var body: some View {
        // The largest text needs the whole width.
        let isLarge = size.isAccessibilitySize
        let layout = isLarge ? AnyLayout(VStackLayout(alignment: .leading, spacing: 8)) : AnyLayout(HStackLayout(alignment: .center, spacing: 13))
        layout {
            Tile(icon: icon, look: .amber)
            VStack(alignment: .leading, spacing: 3) {
                Text(entry.title.visible).font(.body.weight(.semibold)).lineLimit(isLarge ? 4 : 2)
                Text(entry.need.ask).font(.subheadline).foregroundStyle(.secondary).lineLimit(isLarge ? 4 : 2)
            }
            if !isLarge { Spacer(minLength: 8) }
            Ago(date: entry.since, mac: mac).font(.caption.weight(.medium).monospacedDigit()).foregroundStyle(.secondary)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(14)
        .card(.asks, isChosen: isChosen)
    }
}

/// Something that a project's orchestrator wants to do. It has no task of its own to open.
private struct ActionRow: View {
    let entry: Inbox.Entry
    let action: ProjectAction
    let project: Project
    let place: Place

    var body: some View {
        Button { place.decide(.approval(Approval(.action(action, project: project.id), of: action.taskId))) } label: { NeedRow(entry: entry, mac: place.mac) }
            .buttonStyle(.press)
            .swipeActions {
                AsyncButton(role: .destructive) { try? await place.mac.dismiss(action, of: project) } label: { Text("Don't") }
            }
    }
}

struct TaskRow: View {
    let task: BoardTask
    let mac: MacModel
    var isChosen = false
    @Environment(\.dynamicTypeSize) private var size

    var body: some View {
        VStack(alignment: .leading, spacing: 7) {
            HStack(alignment: .firstTextBaseline) {
                Text(task.title.visible).font(.body.weight(task.unread == true ? .bold : .medium)).lineLimit(size.isAccessibilitySize ? 4 : 2)
                Spacer(minLength: 8)
                if task.unread == true {
                    Image(systemName: "circle.fill").font(.system(size: 9)).foregroundStyle(.steel).accessibilityLabel("Unread")
                }
            }
            ViewThatFits(in: .horizontal) {
                HStack { details }
                VStack(alignment: .leading, spacing: 2) { details }
            }
            if let progress = task.todoProgress, progress.total > 0, task.column == .running {
                ProgressLine(part: Double(progress.completed) / Double(progress.total)).padding(.top, 3)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.horizontal, 16)
        .padding(.vertical, 14)
        .card(isChosen: isChosen)
    }

    @ViewBuilder private var details: some View {
        StatusLabel(status: TaskStatus(task))
        Text(mac.project(of: task)?.name ?? task.folderName).lineLimit(1).font(.caption).foregroundStyle(.secondary)
        if let progress = task.todoProgress, progress.total > 0 {
            Label("\(progress.completed) of \(progress.total)", systemImage: "checklist").labelStyle(.close).font(.caption).foregroundStyle(.secondary)
        }
        Ago(date: Date(timeIntervalSince1970: Double(task.updatedAt) / 1000), mac: mac).font(.caption).foregroundStyle(.secondary)
    }
}
