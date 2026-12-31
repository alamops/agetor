import AgetorFeatures
import AgetorModels
import SwiftUI
import UIKit

/// One task: what Agetor knows of it, its history, what it asks, and the field to write to it.
struct TaskScreen: View {
    let place: Place
    let id: String
    @State private var showsDetails = false
    @Environment(\.scenePhase) private var phase

    private var model: TaskModel { place.model(id) }

    var body: some View {
        let model = model
        Group {
            if model.isGone {
                ContentUnavailableView("This task is gone", systemImage: "trash", description: Text("It was deleted."))
            } else if let task = model.task {
                if task.isPipeline { PipelineScreen(place: place, model: model, task: task) } else { ChatScreen(place: place, model: model, task: task) }
            } else if place.mac.isConnected {
                ProgressView()
            } else {
                ContentUnavailableView(place.mac.badge, systemImage: "moon.zzz", description: Text("This task shows when your computer is back."))
            }
        }
        .navigationTitle(title)
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItemGroup(placement: .topBarTrailing) {
                if model.canStop { StopButton(model: model) }
                TaskMenu(model: model, place: place, showsDetails: $showsDetails)
            }
        }
        .sheet(isPresented: $showsDetails) { TaskDetails(model: model).endsDictation() }
        .onAppear { trace("task appears") }.onDisappear { trace("task disappears") }
        .background { OnScreen { isOn in trace("on screen \(isOn)"); Task { if isOn { await model.open() } else { model.close() } } }.accessibilityHidden(true) }
    }

    private var title: String {
        guard let task = model.task else { return "Task" }
        if let lead = task.crewLeadOf, let project = place.mac.projects.first(where: { $0.id == lead }) { return project.name.visible }
        return task.title.visible
    }
}

@MainActor private func trace(_ line: String) {
    let file = URL.documentsDirectory.appending(path: "chat.txt")
    let text = "\(Date.now.timeIntervalSince1970) [\(UserDefaults.standard.string(forKey: "demo-chat") ?? "-")] \(line)\n"
    if let handle = try? FileHandle(forWritingTo: file) {
        _ = try? handle.seekToEnd()
        try? handle.write(contentsOf: Data(text.utf8))
        try? handle.close()
    } else {
        try? Data(text.utf8).write(to: file)
    }
}

/// Tells when a screen comes and goes. When a task is opened again, SwiftUI says `onDisappear` once right after `onAppear` and nothing after that, so
/// the chat on the screen would hear of nothing new.
private struct OnScreen: UIViewRepresentable {
    let changes: @MainActor (Bool) -> Void

    func makeUIView(context: Context) -> Probe {
        let view = Probe()
        view.isUserInteractionEnabled = false
        view.changes = changes
        return view
    }

    func updateUIView(_ view: Probe, context: Context) { view.changes = changes }

    final class Probe: UIView {
        var changes: (@MainActor (Bool) -> Void)?
        private var isOn = false

        override func didMoveToWindow() {
            super.didMoveToWindow()
            guard isOn != (window != nil) else { return }
            isOn.toggle()
            changes?(isOn)
        }
    }
}

private struct StopButton: View {
    let model: TaskModel

    var body: some View {
        AsyncButton { await model.stop() } label: { Label("Stop", systemImage: "stop.fill") }
            .tint(Color.bad)
    }
}

/// The history with what the task asks at its end, and the field to write in.
private struct ChatScreen: View {
    let place: Place
    let model: TaskModel
    let task: BoardTask
    @State private var position: ScrollPosition
    @State private var follow = ChatFollow()
    @State private var layout = ChatLayout()

    /// What makes the chat longer without the user.
    private struct Growth: Equatable {
        let event: Int64?
        let cards: [String]
        let task: Int64
        let queued: Int
    }

    /// What the reading of older history starts again for.
    private struct Older: Equatable {
        let first: Transcript.Row.ID?
        let isConnected: Bool
    }

    init(place: Place, model: TaskModel, task: BoardTask) {
        (self.place, self.model, self.task) = (place, model, task)
        _position = State(initialValue: Self.start(place.positions[model.id]))
    }

    /// Where the user left the chat, or nowhere in particular, which is the end.
    private static func start(_ spot: Spot?) -> ScrollPosition {
        spot.map { ScrollPosition(id: $0.row, anchor: .bottom) } ?? ScrollPosition(idType: Transcript.Row.ID.self)
    }

    nonisolated fileprivate static let space = "chat"

    /// The last event that the user has had before them for a moment. What comes after it moves in.
    @State private var known: Int64?
    @Environment(\.isLively) private var isLively

    /// What `known` waits for: that nothing new came for a moment.
    private struct Rest: Equatable {
        let event: Int64?
        let isConnected: Bool
    }

    var body: some View {
        ScrollView {
            LazyVStack(alignment: .leading, spacing: 14) {
                if model.hasOlder {
                    ProgressView()
                        .frame(maxWidth: .infinity)
                        .task(id: Older(first: model.rows.first?.id, isConnected: model.mac.isConnected)) { await model.readOlder() }
                }
                Rows(model: model, known: known, layout: layout)
                VStack(alignment: .leading, spacing: 14) { waiting }
                    .animation(.spring(duration: 0.45, bounce: 0.2), value: model.cards.map(\.id))
            }
            .scrollTargetLayout()
            .frame(maxWidth: 760)
            .padding()
            .frame(maxWidth: .infinity)
            .onGeometryChange(for: CGRect.self) { $0.frame(in: .named(Self.space)) } action: { layout.history = $0; measure() }
        }
        .scrollPosition($position, anchor: .bottom)
        .defaultScrollAnchor(.bottom)
        .defaultScrollAnchor(place.positions[model.id] == nil ? .bottom : .top, for: .initialOffset)
        .defaultScrollAnchor(follow.reads ? .top : .bottom, for: .sizeChanges)
        // A short chat begins at the top.
        .defaultScrollAnchor(.top, for: .alignment)
        .scrollDismissesKeyboard(.interactively)
        .onScrollPhaseChange { _, phase in
            if phase.motion == .touched || phase.motion == .scrolled { layout.letGo() }
            if follow.moved(phase.motion) { toEnd() }
        }
        // Before the bars, so that it stands above the field and not on its Send.
        .overlay(alignment: .bottomTrailing) {
            if follow.isAway {
                Button {
                    layout.letGo()
                    follow.go()
                    withAnimation(.snappy) { toEnd() }
                } label: {
                    Image(systemName: "arrow.down").font(.body.weight(.bold)).foregroundStyle(.tint).frame(width: 44, height: 44).glass(in: Circle()).contentShape(.circle)
                }
                .buttonStyle(.press)
                .accessibilityLabel("Jump to the latest")
                .padding(.trailing, 16)
                .padding(.bottom, 8)
                .transition(.grows(isLively, 0.5))
            }
        }
        .animation(.spring(duration: 0.3, bounce: 0.3), value: follow.isAway)
        .safeAreaInset(edge: .top, spacing: 0) {
            Header(task: task, model: model, place: place).onGeometryChange(for: CGFloat.self) { $0.frame(in: .named(Self.space)).maxY } action: { layout.top = $0; measure() }
        }
        .bar(.bottom) {
            Composer(model: model).onGeometryChange(for: CGFloat.self) { $0.frame(in: .named(Self.space)).minY } action: { layout.floor = $0; measure() }
        }
        .coordinateSpace(.named(Self.space))
        .environment(\.chatLayout, layout)
        .background { Color.canvas.ignoresSafeArea() }
        .onAppear {
            let last = place.positions[model.id]
            (layout.wanted, layout.spot) = (last, last)
            follow = ChatFollow(isAtEnd: last == nil)
            layout.changes = { [$follow, $position, weak layout] change in
                guard let layout else { return }
                switch change {
                case .opens: break
                // Else it goes with the end.
                case .closes: if $follow.wrappedValue.follows { return }
                // The user may have gone on since they asked for it.
                case .grows: if !$follow.wrappedValue.reads || $follow.wrappedValue.motion != .still { return }
                }
                layout.letGo()
                $follow.wrappedValue.opened()
                // Else iOS holds on to the row at the bottom, and what is opened above it is pushed up.
                layout.kept = (offset: layout.last.offset, until: ContinuousClock.now + .seconds(1))
                $position.wrappedValue.scrollTo(y: layout.last.offset)
                layout.isNudged = false
            }
            measure()
            trace("starts at \(last?.row.event ?? -1) \(last?.below ?? 0)")
            // What was written meanwhile is not new to the eye: it is there when the screen is.
            known = nil
        }
        .onDisappear {
            // iOS says this once also right after the chat has opened again, when it isn't back at its place yet.
            trace("disappears \(layout.spot?.row.event ?? -1) \(layout.spot?.below ?? 0) away \(follow.isAway)")
            guard layout.wanted == nil else { return }
            // Whoever reads further up finds the same words when the chat is opened again.
            place.positions[model.id] = follow.isAway ? layout.spot : nil
        }
        // Not a `task(id:)`, which SwiftUI ends as soon as a chat is opened again (`OnScreen`).
        .onChange(of: Rest(event: model.transcript.lastId, isConnected: model.mac.isConnected), initial: true) {
            layout.resting?.cancel()
            // After a break everything comes at once.
            guard model.mac.isConnected else { return known = nil }
            layout.resting = Task {
                try? await Task.sleep(for: .seconds(0.8))
                if !Task.isCancelled { known = model.transcript.lastId }
            }
        }
        .onChange(of: Growth(event: model.transcript.lastId, cards: model.cards.map(\.id), task: task.updatedAt, queued: task.queuedInputs?.count ?? 0)) {
            if follow.grew() { toEnd() }
        }
        // Whoever writes wants to see the answer.
        .onChange(of: model.sendings) {
            layout.letGo()
            follow.go()
        }
    }

    /// The history, the header and the field tell of one change one after the other, so this waits for all.
    private func measure() {
        guard !layout.isDue else { return }
        layout.isDue = true
        Task {
            layout.isDue = false
            let history = layout.history
            let new = ChatFollow.Extent(content: history.height, room: CGSize(width: history.width, height: layout.floor - layout.top), offset: layout.top - history.minY)
            let spot = layout.lowest
            // Older rows came above, and iOS doesn't always keep what the user reads in its place then.
            let first = model.rows.first?.id
            let isLonger = layout.first != first && new.content != layout.last.content
            if isLonger, layout.first != nil, layout.wanted == nil, !follow.follows, follow.motion == .still, let before = layout.spot, layout.isAway(from: before) { layout.wanted = before }
            if isLonger { layout.first = first }
            if let wanted = layout.wanted {
                trace("wanted \(wanted.row.event) \(wanted.below) content \(new.content) offset \(new.offset) now \(layout.rows[wanted.row]?.maxY ?? -1) floor \(layout.floor)")
                layout.last = new
                layout.kept = nil
                if new.content > 0, new.room.height > 0, !layout.isReturning { await comeBack(to: wanted) }
                return
            }
            if layout.held != nil { trace("held at \(new.offset) content \(new.content) spot \(spot?.row.event ?? -1) \(spot?.below ?? 0)") }
            if let held = layout.held, follow.motion == .still {
                if ContinuousClock.now > held.until {
                    layout.held = nil
                } else if let end = layout.rows[held.spot.row]?.maxY, abs(end - layout.floor - held.spot.below) > 2 {
                    layout.last = new
                    return scroll(to: new.offset + end - layout.floor - held.spot.below)
                }
            }
            layout.spot = spot ?? layout.spot
            var next = follow
            let scrolls = next.changed(from: layout.last, to: new)
            // iOS doesn't always leave what was opened in its place. A keyboard may move it, and so may VoiceOver later on.
            if let kept = layout.kept, !next.reads || new.room != layout.last.room || ContinuousClock.now > kept.until { layout.kept = nil }
            if let kept = layout.kept, next.motion == .still {
                let place = min(kept.offset, new.end)
                if abs(new.offset - place) > 2 { scroll(to: place) }
            }
            trace("measure \(follow.motion) content \(layout.last.content)>\(new.content) room \(new.room.height) offset \(layout.last.offset)>\(new.offset) follows \(follow.follows)>\(next.follows) end \(next.isAtEnd) reads \(next.reads) scrolls \(scrolls) kept \(layout.kept?.offset ?? -1) spot \(layout.spot?.row.event ?? -1) \(layout.spot?.below ?? 0) first \(first?.event ?? -1) made \(layout.rows.count) held \(layout.held != nil)")
            layout.last = new
            if next != follow { follow = next }
            if scrolls { toEnd() }
            guard new.isPastEnd else { return }
            // Mostly it comes back by itself.
            try? await Task.sleep(for: .milliseconds(250))
            if layout.last == new, follow.motion == .still, layout.wanted == nil { scroll(to: new.end) }
        }
    }

    private func scroll(to offset: CGFloat) {
        // Never the same number twice in a row: that would change nothing.
        layout.isNudged.toggle()
        trace("scroll to \(offset)")
        position.scrollTo(y: max(0, layout.isNudged ? offset + 0.1 : offset))
    }

    /// iOS opens the chat near the row, and moves on from there by itself, so the row is asked for again.
    private func comeBack(to spot: Spot) async {
        layout.isReturning = true
        defer { layout.isReturning = false }
        func isThere() -> Bool { model.rows.contains { $0.id == spot.row } }
        // The history may still be on its way.
        for _ in 0..<20 where layout.wanted == spot && !isThere() { try? await Task.sleep(for: .milliseconds(50)) }
        for _ in 0..<3 where layout.wanted == spot && isThere() {
            position.scrollTo(id: spot.row, anchor: .bottom)
            try? await Task.sleep(for: .milliseconds(60))
        }
        // The user scrolls already.
        guard layout.wanted == spot else { return }
        layout.wanted = nil
        if isThere() {
            // Its end stands at the field now, more or less.
            let end = layout.rows[spot.row]?.maxY ?? layout.floor
            scroll(to: layout.top - layout.history.minY + end - layout.floor - spot.below)
            // What iOS finds out about the rows above it still moves it.
            layout.held = (spot: spot, until: ContinuousClock.now + .seconds(1))
        } else {
            follow.go()
        }
        measure()
    }

    /// To an edge, and not to the last row: that is a guess in a lazy stack, and with it iOS moved away from the end again by itself.
    private func toEnd() { position.scrollTo(edge: layout.last.fits ? .top : .bottom) }

    @ViewBuilder private var waiting: some View {
        if let todo = model.transcript.todo, task.column == .running { TodoView(todo: todo) }
        if task.crewLeadOf != nil, task.runId == nil {
            Text("Tell the orchestrator what you want to get done. It plans the work, makes tasks for it, and asks you when it needs you.").foregroundStyle(.secondary)
        }
        StartCard(model: model, place: place)
        ForEach(model.cards, id: \.id) { CardView(card: $0, place: place).transition(.grows(isLively, 0.92, from: .bottom)) }
        if let plan = task.planToApprove { PlanCard(plan: plan, task: task, place: place) }
        if let paused = task.fxRecovery, task.column != .running { PausedCard(paused: paused, task: task, place: place) }
        ForEach(task.queuedInputs?.filter { !$0.hidden } ?? []) { input in
            Label(input.text.visible, systemImage: "hourglass").font(.callout).foregroundStyle(.secondary).accessibilityHint("Waits for the agent")
        }
        if model.isWorking { Working().transition(.opacity) }
    }
}

/// A view of its own, so that a chat of thousands of rows isn't gone through for each one that scrolls by.
private struct Rows: View {
    let model: TaskModel
    let known: Int64?
    let layout: ChatLayout

    var body: some View {
        let rows = model.rows
        let joined = Set(zip(rows, rows.dropFirst()).lazy.filter { $0.isActivity && $1.isActivity }.map(\.1.id))
        ForEach(rows) { row in
            TranscriptRow(row: row, model: model, isJoined: joined.contains(row.id))
                .arrives(known.map { row.id.event > $0 } ?? false, from: row.isUsers ? .bottomTrailing : .bottomLeading)
                .onGeometryChange(for: CGRect.self) { $0.frame(in: .named(ChatScreen.space)) } action: { layout.rows[row.id] = $0 }
                .onDisappear { layout.rows[row.id] = nil }
        }
    }
}

/// Where the history of a chat and the field are. Nothing is drawn for it, and it changes with every step of a scroll.
/// `ChatScreen` measures it because the insets of the scroll view said, with the keyboard up, that a chat at its end was not there.
@MainActor final class ChatLayout {
    fileprivate var history = CGRect.zero
    /// Where the header ends.
    fileprivate var top: CGFloat = 0
    /// Where the field begins, with the keyboard under it.
    fileprivate var floor: CGFloat = 0
    fileprivate var last = ChatFollow.Extent(content: 0, room: .zero, offset: 0)
    fileprivate var isDue = false
    /// What the user does to something in the chat.
    enum Change {
        /// They read it then, so the chat doesn't go to its end.
        case opens
        case closes
        /// What they opened has more to show, which came later.
        case grows
    }
    fileprivate var changes: ((Change) -> Void)?
    /// Where the history was when the user opened something in it. It is held there until that has its size.
    fileprivate var kept: (offset: CGFloat, until: ContinuousClock.Instant)?
    fileprivate var isNudged = false
    /// Where the rows are that iOS has made: those on the screen, and some around it.
    fileprivate var rows: [Transcript.Row.ID: CGRect] = [:]
    /// The first row of the history, which changes when older ones come.
    fileprivate var first: Transcript.Row.ID?
    /// What the user has before them.
    fileprivate var spot: Spot?
    /// Where the chat has to go, until it is there.
    fileprivate var wanted: Spot?
    fileprivate var isReturning = false
    /// Where it was put, and stays for a moment.
    fileprivate var held: (spot: Spot, until: ContinuousClock.Instant)?
    fileprivate var resting: Task<Void, Never>?

    /// The user goes on from here.
    fileprivate func letGo() { (wanted, held) = (nil, nil) }

    func notes(_ change: Change) { changes?(change) }

    /// The last row on the screen, however little of it shows.
    fileprivate var lowest: Spot? {
        rows.filter { $0.value.minY < floor }.max { ($0.key.event, $0.key.part) < ($1.key.event, $1.key.part) }.map { Spot(row: $0.key, below: $0.value.maxY - floor) }
    }
    fileprivate func isAway(from spot: Spot) -> Bool { rows[spot.row].map { abs($0.maxY - floor - spot.below) > 2 } ?? true }
}

extension EnvironmentValues {
    @Entry var chatLayout: ChatLayout?
}

extension ScrollPhase {
    fileprivate var motion: ChatFollow.Motion {
        switch self {
        case .idle: .still
        case .tracking: .touched
        case .interacting, .decelerating: .scrolled
        case .animating: .animated
        @unknown default: .scrolled
        }
    }
}

/// The facts that decide how careful to be, always on screen.
private struct Header: View {
    let task: BoardTask
    let model: TaskModel
    let place: Place
    @Environment(\.dynamicTypeSize) private var type

    private var agent: String {
        let harness = task.phone?.harness ?? task.agent
        return [harness, task.phone?.model ?? task.model, task.phone?.effort ?? task.effort, task.phone?.mode ?? task.mode].compactMap(\.self).joined(separator: " · ")
    }

    /// The chat of an orchestrator is no work to start or to review.
    private var status: TaskStatus? {
        switch model.status {
        case .notStarted, .backlog, .ready, .review, .done: task.crewLeadOf == nil ? model.status : nil
        default: model.status
        }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            let line = type.isAccessibilitySize ? AnyLayout(VStackLayout(alignment: .leading, spacing: 6)) : AnyLayout(HStackLayout(spacing: 10))
            line {
                if let status {
                    StatusLabel(status: status).padding(.horizontal, 10).padding(.vertical, 5).background(status.tone.light.opacity(0.18), in: .capsule)
                }
                worker.frame(maxWidth: .infinity, alignment: .leading)
            }
            if task.phone?.runsWithoutAsking == true {
                Label("Acts without asking you", systemImage: "bolt.fill").labelStyle(.close).font(.caption.weight(.semibold)).foregroundStyle(Color.asks)
            }
            UnlockChip(mac: model.mac)
        }
        // It is always on screen, and with the largest text it left no room for the chat.
        .dynamicTypeSize(...DynamicTypeSize.accessibility1)
        .padding(.horizontal)
        .padding(.top, 4)
        .padding(.bottom, 10)
        .background {
            ZStack {
                Rectangle().fill(.ultraThinMaterial)
                Color.canvas.opacity(0.7)
            }
            .ignoresSafeArea(edges: [.top, .trailing])
        }
        .overlay(alignment: .bottom) {
            ZStack {
                Rectangle().fill(Color.hairline).frame(height: 1)
                if model.isWorking { Beam().transition(.opacity) }
            }
        }
        .animation(.snappy, value: status)
    }

    @ViewBuilder private var worker: some View {
        if model.canChooseWorker {
            Button { place.chooseWorker(of: task) } label: {
                HStack(spacing: 5) {
                    Text(agent.visible).foregroundStyle(Color.secondary).multilineTextAlignment(.leading)
                    Image(systemName: "chevron.down").font(.caption2.weight(.bold)).foregroundStyle(.tint)
                }
                .font(.caption.weight(.medium))
                .padding(.horizontal, 10)
                .padding(.vertical, 5)
                .background(Color.inset, in: .rect(cornerRadius: 13, style: .continuous))
                .contentShape(Rectangle().inset(by: -10))
            }
            .buttonStyle(.press)
            .accessibilityLabel("Who does it")
            .accessibilityValue(agent.visible)
        } else {
            Text(agent.visible).font(.caption.weight(.medium)).foregroundStyle(.secondary)
        }
    }
}

private struct TodoView: View {
    let todo: Transcript.Todo
    @State private var isOpen = false
    @Environment(\.chatLayout) private var layout

    var body: some View {
        let done = todo.items.count { $0.status == .completed }
        VStack(alignment: .leading, spacing: 12) {
            list(done)
            ProgressLine(part: Double(done) / Double(max(todo.items.count, 1)))
        }
        .padding(14)
        .card(.works, radius: 18)
    }

    private func list(_ done: Int) -> some View {
        DisclosureGroup(isExpanded: $isOpen) {
            VStack(alignment: .leading, spacing: 6) {
                ForEach(Array(todo.items.enumerated()), id: \.offset) { item in
                    Label {
                        Text(item.element.text.visible).strikethrough(item.element.status == .completed)
                    } icon: {
                        switch item.element.status {
                        case .completed: Image(systemName: "checkmark.circle.fill").foregroundStyle(Color.good).accessibilityLabel("Done")
                        case .inProgress: Color.clear.frame(width: 16, height: 16).overlay { Spinner() }.accessibilityElement(children: .ignore).accessibilityLabel("In progress")
                        case .pending: Image(systemName: "circle").foregroundStyle(.tertiary).accessibilityLabel("Open")
                        }
                    }
                }
            }
            .font(.callout)
            .frame(maxWidth: .infinity, alignment: .leading)
        } label: {
            HStack(spacing: 10) {
                ActivityMark(icon: "checklist")
                Text("\(done) of \(todo.items.count) steps done").font(.callout.weight(.semibold)).contentTransition(.numericText())
            }
        }
        .disclosureGroupStyle(.activity)
        .onChange(of: isOpen) { layout?.notes(isOpen ? .opens : .closes) }
    }
}

private struct Composer: View {
    @Bindable var model: TaskModel
    @FocusState private var isWriting: Bool
    /// Counts what was sent.
    @State private var sent = 0

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            ProblemText(problem: model.problem)
            if let drafts = model.task?.backlog, !drafts.isEmpty { Drafts(drafts: drafts, model: model) }
            HStack(alignment: .bottom, spacing: 8) {
                TextField((model.task?.crewLeadOf == nil ? "Write to the agent" : "Write to the orchestrator") as LocalizedStringKey, text: $model.text, axis: .vertical)
                    .lineLimit(1...8)
                    .focused($isWriting)
                    .dictates(into: $model.text, isEnabled: !model.isSending)
                    .padding(.leading, 10)
                    .padding(.vertical, 8)
                Menu {
                    AsyncButton(sendsText: true) { await model.saveDraft() } label: { Label("Save as a draft", systemImage: "tray.and.arrow.down") }
                        .disabled(!model.canSaveDraft)
                } label: {
                    Image(systemName: "ellipsis").font(.body.weight(.semibold)).foregroundStyle(Color.secondary).frame(width: 32, height: 38).contentShape(.rect)
                }
                .accessibilityLabel("Message options")
                AsyncButton(sendsText: true) {
                    sent += 1
                    await model.send()
                } label: {
                    let isReady = model.canSend
                    Image(systemName: "arrow.up").font(.system(size: 17, weight: .bold)).foregroundStyle(isReady ? AnyShapeStyle(.white) : AnyShapeStyle(.tertiary))
                        .symbolEffect(.bounce.up, options: .nonRepeating, value: sent)
                        .frame(width: 38, height: 38)
                        .background { Circle().fill(Color.inset).overlay { Circle().fill(.steel).scaleEffect(isReady ? 1 : 0.2).opacity(isReady ? 1 : 0) } }
                        .animation(.spring(duration: 0.35, bounce: 0.4), value: isReady)
                }
                .buttonStyle(PressStyle(fades: false))
                .accessibilityLabel("Send")
                .keyboardShortcut(.return, modifiers: .command)
                .disabled(!model.canSend)
                .sensoryFeedback(.impact(weight: .medium), trigger: sent)
            }
            if let obstacle = model.obstacle { Text(obstacle).font(.footnote).foregroundStyle(.secondary).padding(.horizontal, 10) }
            else if !model.mac.isConnected { Text("You can write now, and send when your computer is back.").font(.footnote).foregroundStyle(.secondary).padding(.horizontal, 10) }
        }
        .padding(7)
        .glass(in: .rect(cornerRadius: 26, style: .continuous))
        .overlay { RoundedRectangle(cornerRadius: 26, style: .continuous).strokeBorder(Color.accentColor.opacity(isWriting ? 0.7 : 0), lineWidth: 1.5) }
        .animation(.snappy, value: isWriting)
        .frame(maxWidth: 760)
        .padding(.horizontal, 12)
        .padding(.top, 10)
        .padding(.bottom, 6)
        .frame(maxWidth: .infinity)
        .background { LinearGradient(colors: [.canvas.opacity(0), .canvas.opacity(0.92)], startPoint: .top, endPoint: .center).ignoresSafeArea() }
        .onKeyPress(.escape) {
            isWriting = false
            return .handled
        }
    }
}

/// What the user saved for later, here or on the Mac.
private struct Drafts: View {
    let drafts: [SavedDraft]
    let model: TaskModel

    var body: some View {
        Menu {
            ForEach(drafts) { draft in
                Menu(draft.text.oneLine) {
                    Button("Put it in the field", systemImage: "square.and.pencil") { model.use(draft) }
                    Button("Delete", systemImage: "trash", role: .destructive) { Task { await model.delete(draft) } }
                }
            }
        } label: {
            Label("^[\(drafts.count) saved draft](inflect: true)", systemImage: "tray").font(.footnote)
        }
    }
}
