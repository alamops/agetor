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
        .onAppear { Task { await model.open() } }
        .onDisappear { model.close() }
    }

    private var title: String {
        guard let task = model.task else { return "Task" }
        if let lead = task.crewLeadOf, let project = place.mac.projects.first(where: { $0.id == lead }) { return project.name.visible }
        return task.title.visible
    }
}

private struct StopButton: View {
    let model: TaskModel

    var body: some View {
        AsyncButton { await model.stop() } label: { Label("Stop", systemImage: "stop.fill") }
            .tint(.red)
    }
}

/// The history with what the task asks at its end, and the field to write in.
private struct ChatScreen: View {
    let place: Place
    let model: TaskModel
    let task: BoardTask
    @State private var position: Transcript.Row.ID?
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

    private static let end = Transcript.Row.ID(event: .max, part: 0)
    nonisolated private static let space = "chat"

    var body: some View { ScrollViewReader { proxy in chat(proxy) } }

    private func chat(_ proxy: ScrollViewProxy) -> some View {
        ScrollView {
            LazyVStack(alignment: .leading, spacing: 14) {
                if model.hasOlder {
                    ProgressView()
                        .frame(maxWidth: .infinity)
                        .task(id: Older(first: model.rows.first?.id, isConnected: model.mac.isConnected)) { await model.readOlder() }
                }
                ForEach(model.rows) { TranscriptRow(row: $0, model: model) }
                VStack(alignment: .leading, spacing: 14) { waiting }
                    .id(Self.end)
            }
            .scrollTargetLayout()
            .frame(maxWidth: 760)
            .padding()
            .frame(maxWidth: .infinity)
            .onGeometryChange(for: CGRect.self) { $0.frame(in: .named(Self.space)) } action: { layout.history = $0; measure(proxy) }
        }
        .scrollPosition(id: $position, anchor: .bottom)
        .defaultScrollAnchor(.bottom)
        .scrollDismissesKeyboard(.interactively)
        .onScrollPhaseChange { _, phase in trace("phase \(phase)"); if follow.moved(phase.motion) { toEnd(proxy) } }
        // Before the bars, so that it stands above the field and not on its Send.
        .overlay(alignment: .bottomTrailing) {
            if follow.isAway {
                Button("Jump to the latest", systemImage: "arrow.down") {
                    follow.go()
                    withAnimation { toEnd(proxy) }
                }
                    .labelStyle(.iconOnly)
                    .buttonStyle(.borderedProminent)
                    .buttonBorderShape(.circle)
                    .padding()
            }
        }
        .onScrollGeometryChange(for: ScrollGeometry.self) { $0 } action: { _, g in trace("geometry offset \(g.contentOffset.y) size \(g.contentSize.height) container \(g.containerSize.height) insets \(g.contentInsets.top) \(g.contentInsets.bottom)") }
        .safeAreaInset(edge: .top, spacing: 0) {
            Header(task: task, model: model, place: place).onGeometryChange(for: CGFloat.self) { $0.frame(in: .named(Self.space)).maxY } action: { layout.top = $0; trace("top \($0)") }
        }
        .safeAreaInset(edge: .bottom, spacing: 0) {
            Composer(model: model).onGeometryChange(for: CGFloat.self) { $0.frame(in: .named(Self.space)).minY } action: { layout.floor = $0; measure(proxy) }
        }
        .coordinateSpace(.named(Self.space))
        .environment(\.chatLayout, layout)
        .onAppear {
            let last = place.positions[model.id] ?? Self.end
            position = last
            follow = ChatFollow(isAtEnd: last == Self.end)
        }
        .onChange(of: Growth(event: model.transcript.lastId, cards: model.cards.map(\.id), task: task.updatedAt, queued: task.queuedInputs?.count ?? 0)) {
            trace("grew")
            if follow.grew() { toEnd(proxy) }
        }
        // Whoever writes wants to see the answer.
        .onChange(of: model.sendings) { follow.go() }
        // Whoever reads further up finds the same row when the chat is opened again.
        .onChange(of: follow.isAway ? position : Self.end) { _, new in place.positions[model.id] = new }
    }

    /// The history and the field tell of one change one after the other, so this waits for both.
    private func measure(_ proxy: ScrollViewProxy) {
        guard !layout.isDue else { return }
        layout.isDue = true
        Task {
            layout.isDue = false
            let history = layout.history
            let new = ChatFollow.Extent(content: history.height, room: CGSize(width: history.width, height: layout.floor), offset: -history.minY)
            let fits = history.height <= layout.floor - layout.top + 1
            trace("measure \(follow.motion) minY \(history.minY) content \(history.height) top \(layout.top) floor \(layout.floor) follows \(follow.follows) end \(new.isAtEnd) fits \(fits)")
            if fits, !variant.isEmpty {
                layout.hasOpened = false
                layout.last = new
                if follow != ChatFollow() { follow = ChatFollow() }
                if variant == "b", !new.isAtEnd { toEnd(proxy) }
                return
            }
            var next = follow
            if layout.hasOpened { next.opened() }
            layout.hasOpened = false
            let scrolls = next.changed(from: layout.last, to: new)
            layout.last = new
            if next != follow { follow = next }
            if scrolls { toEnd(proxy) }
        }
    }

    /// Its position is the end already while it follows, so setting that again would do nothing.
    private func toEnd(_ proxy: ScrollViewProxy) {
        let fits = layout.history.height <= layout.floor - layout.top + 1
        trace("toEnd fits \(fits)")
        if variant == "a", fits { return }
        proxy.scrollTo(Self.end, anchor: .bottom)
    }

    private var variant: String { UserDefaults.standard.string(forKey: "chatVariant") ?? "" }
    private func trace(_ line: String) {
        let file = URL.documentsDirectory.appending(path: "chat.txt")
        let text = "\(Date.now.timeIntervalSince1970) [\(variant)] \(line)\n"
        if let handle = try? FileHandle(forWritingTo: file) {
            _ = try? handle.seekToEnd()
            try? handle.write(contentsOf: Data(text.utf8))
            try? handle.close()
        } else {
            try? Data(text.utf8).write(to: file)
        }
    }

    @ViewBuilder private var waiting: some View {
        if let todo = model.transcript.todo, task.column == .running { TodoView(todo: todo) }
        if task.crewLeadOf != nil, task.runId == nil {
            Text("Tell the orchestrator what you want to get done. It plans the work, makes tasks for it, and asks you when it needs you.").foregroundStyle(.secondary)
        }
        StartCard(model: model, place: place)
        ForEach(model.cards, id: \.id) { CardView(card: $0, place: place) }
        if let plan = task.planToApprove { PlanCard(plan: plan, task: task, place: place) }
        if let paused = task.fxRecovery, task.column != .running { PausedCard(paused: paused, task: task, place: place) }
        ForEach(task.queuedInputs?.filter { !$0.hidden } ?? []) { input in
            Label(input.text.visible, systemImage: "hourglass").font(.callout).foregroundStyle(.secondary).accessibilityHint("Waits for the agent")
        }
    }
}

/// Where the history of a chat and the field are. Nothing is drawn for it, and it changes with every step of a scroll.
/// `ChatScreen` measures it because the insets of the scroll view said, with the keyboard up, that a chat at its end was not there.
@MainActor final class ChatLayout {
    fileprivate var history = CGRect.zero
    fileprivate var top: CGFloat = 0
    /// Where the field begins, with the keyboard under it.
    fileprivate var floor: CGFloat = 0
    fileprivate var last = ChatFollow.Extent(content: 0, room: .zero, offset: 0)
    fileprivate var isDue = false
    /// The user opened something in the chat: they read it then, so the chat doesn't go to its end.
    var hasOpened = false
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
        VStack(alignment: .leading, spacing: 4) {
            HStack {
                if let status { StatusLabel(status: status) }
                Spacer()
                UnlockChip(mac: model.mac)
            }
            if model.canChooseWorker {
                Button { place.chooseWorker(of: task) } label: {
                    HStack(spacing: 4) {
                        Text(agent.visible).foregroundStyle(.secondary).multilineTextAlignment(.leading)
                        Image(systemName: "chevron.down").imageScale(.small).foregroundStyle(.tint)
                    }
                    .font(.caption)
                    .contentShape(Rectangle().inset(by: -10))
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Who does it")
                .accessibilityValue(agent.visible)
            } else {
                Text(agent.visible).font(.caption).foregroundStyle(.secondary)
            }
            if task.phone?.runsWithoutAsking == true {
                Label("Acts without asking you", systemImage: "bolt.fill").labelStyle(.close).font(.caption).foregroundStyle(.orange)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.horizontal)
        .padding(.vertical, 8)
        .background(.bar)
        .overlay(alignment: .bottom) { Divider() }
    }
}

private struct TodoView: View {
    let todo: Transcript.Todo
    @State private var isOpen = false
    @Environment(\.chatLayout) private var layout

    var body: some View {
        DisclosureGroup(isExpanded: $isOpen) {
            VStack(alignment: .leading, spacing: 6) {
                ForEach(Array(todo.items.enumerated()), id: \.offset) { item in
                    Label {
                        Text(item.element.text.visible).strikethrough(item.element.status == .completed)
                    } icon: {
                        switch item.element.status {
                        case .completed: Image(systemName: "checkmark.circle").accessibilityLabel("Done")
                        case .inProgress: Image(systemName: "circle.lefthalf.filled").accessibilityLabel("In progress")
                        case .pending: Image(systemName: "circle").accessibilityLabel("Open")
                        }
                    }
                }
            }
            .font(.callout)
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.top, 6)
        } label: {
            Label("\(todo.items.count { $0.status == .completed }) of \(todo.items.count) steps done", systemImage: "checklist").font(.callout)
        }
        .onChange(of: isOpen) { if isOpen { layout?.hasOpened = true } }
        .padding(12)
        .background(Color(.secondarySystemBackground), in: .rect(cornerRadius: 12))
    }
}

private struct Composer: View {
    @Bindable var model: TaskModel
    @FocusState private var isWriting: Bool

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            ProblemText(problem: model.problem)
            if let drafts = model.task?.backlog, !drafts.isEmpty { Drafts(drafts: drafts, model: model) }
            HStack(alignment: .bottom, spacing: 8) {
                TextField((model.task?.crewLeadOf == nil ? "Write to the agent" : "Write to the orchestrator") as LocalizedStringKey, text: $model.text, axis: .vertical)
                    .lineLimit(1...8)
                    .focused($isWriting)
                    .dictates(into: $model.text, isEnabled: !model.isSending)
                    .padding(.horizontal, 12)
                    .padding(.vertical, 8)
                    .background(Color(.secondarySystemBackground), in: .rect(cornerRadius: 18))
                Menu {
                    AsyncButton(sendsText: true) { await model.saveDraft() } label: { Label("Save as a draft", systemImage: "tray.and.arrow.down") }
                        .disabled(!model.canSaveDraft)
                } label: {
                    Image(systemName: "ellipsis.circle").font(.title2)
                }
                .accessibilityLabel("Message options")
                .padding(.bottom, 4)
                AsyncButton(sendsText: true) { await model.send() } label: { Image(systemName: "arrow.up.circle.fill").font(.title) }
                    .accessibilityLabel("Send")
                    .keyboardShortcut(.return, modifiers: .command)
                    .disabled(!model.canSend)
                    .padding(.bottom, 1)
            }
            if let obstacle = model.obstacle { Text(obstacle).font(.footnote).foregroundStyle(.secondary) }
            else if !model.mac.isConnected { Text("You can write now, and send when your computer is back.").font(.footnote).foregroundStyle(.secondary) }
        }
        .frame(maxWidth: 760)
        .padding(.horizontal)
        .padding(.vertical, 8)
        .frame(maxWidth: .infinity)
        .background(.bar)
        .overlay(alignment: .top) { Divider() }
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
