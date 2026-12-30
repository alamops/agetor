import AgetorFeatures
import AgetorModels
import SwiftUI

/// The projects of the Mac, with the chat of each one's orchestrator, and what is set up beside them.
struct ProjectsView: View {
    let place: Place

    @State private var start = Date.now

    var body: some View {
        List {
            ForEach(Array(place.projects.enumerated()), id: \.element.id) { item in
                ProjectCard(project: item.element, place: place).bareRow(above: item.offset == 0 ? 10 : 7, below: 7).enters(item.offset, since: start)
            }
            if place.canSetUp {
                PartTitle(text: "Set up").bareRow(above: 16)
                VStack(spacing: 0) {
                    setUp("Pipelines", "Steps that hand work on to each other", "point.3.connected.trianglepath.dotted", .shows) { place.panel = .pipelines }
                    Divider().padding(.leading, 66)
                    setUp("Agents", "Who does the work, and how", "person.2.fill", .works) { place.panel = .agents }
                    Divider().padding(.leading, 66)
                    setUp("Coding agents", "Accounts on your computer", "cpu.fill", .good) { place.panel = .accounts }
                }
                .card()
                .disabled(!place.mac.isConnected)
                .bareRow(below: 16)
                .enters(place.projects.count, since: start)
            }
        }
        .cardList()
        .overlay {
            if place.projects.isEmpty, !place.canSetUp {
                NothingToShow(mac: place.mac) {
                    ContentUnavailableView("No projects yet", systemImage: "folder", description: Text("Create one in Agetor on your computer."))
                }
            }
        }
        .refreshable { await place.mac.refresh() }
    }

    private func setUp(_ name: String, _ about: String, _ icon: String, _ tone: Tone, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            HStack(spacing: 13) {
                Tile(icon: icon, tone: tone, base: 38)
                VStack(alignment: .leading, spacing: 2) {
                    Text(name).font(.body.weight(.medium))
                    Text(about).font(.footnote).foregroundStyle(.secondary)
                }
                Spacer(minLength: 0)
                Image(systemName: "chevron.right").font(.footnote.weight(.bold)).foregroundStyle(.tertiary)
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 12)
            .contentShape(.rect)
        }
        .buttonStyle(.press)
        .accessibilityLabel(name)
        .accessibilityHint(about)
    }
}

/// The first letter of a project, on a color that stays its own.
struct Monogram: View {
    let name: String
    @ScaledMetric private var scale = 1.0

    private static let colors: [(UInt32, UInt32)] = [
        (0x3D82F6, 0x1647AE), (0x15A3B8, 0x0B5F77), (0x8B6CF0, 0x5031A8), (0x1FA97A, 0x0B6349), (0xE0705A, 0x9C3527), (0x6C7FA3, 0x36455F),
    ]

    var body: some View {
        let size = 46 * min(scale, 1.4)
        // Swift's own hash is another one after each start.
        let color = Self.colors[name.utf8.reduce(0) { ($0 &* 31 &+ Int($1)) & 0xFFFF } % Self.colors.count]
        Text(name.first.map { String($0).uppercased() } ?? "?")
            .font(.system(size: size * 0.46, weight: .bold).width(.expanded))
            .foregroundStyle(.white)
            .frame(width: size, height: size)
            .background(LinearGradient(colors: [Color(hex: color.0), Color(hex: color.1)], startPoint: .topLeading, endPoint: .bottomTrailing), in: .rect(cornerRadius: size * 0.3, style: .continuous))
            .accessibilityHidden(true)
    }
}

private struct ProjectCard: View {
    let project: Project
    let place: Place
    @State private var problem: Problem?
    @Environment(\.dynamicTypeSize) private var size

    var body: some View {
        let mac = place.mac
        let tasks = mac.tasks.values.filter { $0.crewId == project.id && $0.isOnBoard }
        let running = tasks.count { $0.column == .running }
        VStack(alignment: .leading, spacing: 14) {
            let head = size.isAccessibilitySize ? AnyLayout(VStackLayout(alignment: .leading, spacing: 10)) : AnyLayout(HStackLayout(spacing: 13))
            head {
                Monogram(name: project.name.visible)
                VStack(alignment: .leading, spacing: 3) {
                    Text(project.name.visible).font(.title3.weight(.bold).width(.expanded)).lineLimit(size.isAccessibilitySize ? nil : 2).accessibilityAddTraits(.isHeader)
                    HStack(spacing: 6) {
                        if running > 0 {
                            Spinner().frame(width: 12, height: 12)
                            Text("\(running) running").foregroundStyle(Color.works).contentTransition(.numericText())
                        } else {
                            Text(project.pausedAt == nil ? "Nothing runs" : "Stopped").foregroundStyle(.secondary)
                        }
                    }
                    .font(.subheadline.weight(.medium))
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                if project.pausedAt == nil, running > 0 || !project.leadOff {
                    AsyncButton(role: .destructive) { await attempt { () throws(Problem) in try await mac.stop(project: project) } } label: {
                        Image(systemName: "stop.fill").font(.footnote.weight(.bold)).foregroundStyle(Color.bad)
                            .frame(width: 36, height: 36)
                            .background(Tone.bad.light.opacity(0.14), in: .circle)
                    }
                    .buttonStyle(.press)
                    .accessibilityLabel("Stop everything in it")
                    .disabled(!mac.isConnected || !mac.may(.respond))
                }
            }
            if project.pausedAt != nil {
                Label("Stopped. Write to the orchestrator to go on.", systemImage: "pause.circle").font(.subheadline).foregroundStyle(.secondary)
            }
            if !project.leadOff { chat }
            if project.outside > 0 {
                Button { place.panel = .outside(ProjectForm(project.id, on: mac)) } label: {
                    Label("^[\(project.outside) text](inflect: true) from outside", systemImage: "envelope.badge.shield.half.filled").font(.subheadline.weight(.medium)).foregroundStyle(Color.asks)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(12)
                        .background(Tone.asks.light.opacity(0.16), in: .rect(cornerRadius: 14, style: .continuous))
                }
                .buttonStyle(.press)
                .disabled(!mac.isConnected)
            }
            let layout = size.isAccessibilitySize ? AnyLayout(VStackLayout(spacing: 8)) : AnyLayout(HStackLayout(spacing: 8))
            layout {
                // There are signs for the numbers up to 50.
                shortcut(tasks.count > 50 ? "\(tasks.count) tasks" : "Tasks", (1...50).contains(tasks.count) ? "\(tasks.count).square.fill" : "checklist", says: running > 0 ? "Tasks, \(tasks.count), \(running) running" : "Tasks, \(tasks.count)") { place.showTasks(of: project) }
                    .accessibilityHint("Shows them on the board")
                if place.canMakeTasks, mac.takesTasks(project) {
                    shortcut("New task", "square.and.pencil") { place.panel = .task(TaskForm(on: mac, project: project.id)) }.disabled(!mac.isConnected)
                }
                if place.canUseTerminals {
                    shortcut("Terminal", "terminal.fill") { place.terminal = TerminalModel(.crew(id: project.id), on: mac) }.disabled(!mac.isConnected)
                }
                if mac.offers("PATCH /crews/:id") {
                    shortcut("Settings", "slider.horizontal.3", says: "Settings of the project") { place.panel = .project(ProjectForm(project.id, on: mac)) }.disabled(!mac.isConnected)
                }
            }
            ProblemText(problem: problem)
        }
        .padding(16)
        .card(running > 0 ? .works : nil)
    }

    private func shortcut(_ name: String, _ icon: String, says: String? = nil, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            VStack(spacing: 6) {
                Image(systemName: icon).font(.system(size: 18, weight: .semibold)).foregroundStyle(.tint).frame(height: 22)
                Text(name).font(.caption2.weight(.semibold)).lineLimit(1).minimumScaleFactor(0.8)
            }
            .frame(maxWidth: .infinity)
            .padding(.vertical, 11)
            .background(Color.inset, in: .rect(cornerRadius: 14, style: .continuous))
            .contentShape(.rect)
        }
        .buttonStyle(.press)
        .accessibilityLabel(says ?? name)
    }

    @ViewBuilder private var chat: some View {
        let mac = place.mac
        if let lead = mac.lead(of: project.id) {
            Button { place.task = lead.id } label: { chatLabel }.buttonStyle(.main)
        } else if mac.offers("POST /crews/:id/lead") {
            AsyncButton { await attempt { () throws(Problem) in place.task = try await mac.openLead(of: project.id) } } label: {
                chatLabel
            }
            .buttonStyle(.main)
            .disabled(!mac.isConnected)
        }
    }

    private var chatLabel: some View { Label("Chat with the orchestrator", systemImage: "bubble.left.and.text.bubble.right.fill").frame(maxWidth: .infinity) }

    private func attempt(_ work: @MainActor () async throws(Problem) -> Void) async {
        do throws(Problem) {
            try await work()
            problem = nil
        } catch { problem = error.text == nil ? nil : error }
    }
}
