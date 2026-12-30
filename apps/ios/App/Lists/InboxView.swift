import AgetorFeatures
import AgetorModels
import AgetorSession
import SwiftUI
import UIKit

/// The home screen: what needs the user, what runs, and what is ready for a look.
struct InboxView: View {
    let app: AppModel
    @Bindable var place: Place

    var body: some View {
        let mac = place.mac
        let inbox = mac.inbox
        List(selection: $place.task) {
            if let notifications = app.notifications, notifications.shouldExplain, !app.isDemo { NotificationOffer(notifications: notifications) }
            if mac.historyChanged {
                Section {
                    Label("The activity log on your computer isn't the one this phone knew. If you didn't reset Agetor there, check which phones it lists.", systemImage: "exclamationmark.shield")
                        .font(.footnote)
                }
            }
            if !inbox.needsYou.isEmpty {
                Section("Needs you") {
                    ForEach(inbox.needsYou) { entry in
                        if case .action(let action, let project) = entry.need {
                            ActionRow(entry: entry, action: action, project: project, place: place)
                        } else if case .outside(_, let project) = entry.need {
                            Button { place.panel = .outside(ProjectForm(project.id, on: mac)) } label: { NeedRow(entry: entry, mac: mac) }.tint(.primary)
                        } else {
                            NeedRow(entry: entry, mac: place.mac).tag(entry.taskId)
                        }
                    }
                }
            }
            if !inbox.running.isEmpty { section("Running", inbox.running) }
            if !inbox.review.isEmpty { section("Ready for review", inbox.review) }
            if inbox.unreadable > 0 {
                Section {
                    Label("^[\(inbox.unreadable) more request](inflect: true) on your computer that this version of the app can't show.", systemImage: "desktopcomputer")
                }
                .font(.footnote)
            }
            if let notifications = app.notifications, notifications.areOff, !app.isDemo {
                Section { NotificationSwitch(notifications: notifications) } footer: { Text("You hear from your computer only while this app is open.") }
            }
        }
        .listStyle(.sidebar)
        .overlay {
            if inbox.needsYou.isEmpty, inbox.running.isEmpty, inbox.review.isEmpty {
                NothingToShow(mac: mac) {
                    ContentUnavailableView("Nothing needs you", systemImage: "checkmark.circle", description: Text("Your agents will show here when they do."))
                }
            }
        }
        .refreshable { await mac.refresh() }
    }

    private func section(_ title: String, _ tasks: [BoardTask]) -> some View {
        Section(title) { ForEach(tasks) { TaskRow(task: $0, mac: place.mac).tag($0.id) } }
    }
}

/// An empty list. What it says is true only once the Mac has sent its lists.
struct NothingToShow<Content: View>: View {
    let mac: MacModel
    @ViewBuilder let content: Content

    var body: some View {
        if mac.isCurrent {
            content
        } else if mac.isConnected {
            ProgressView("Reading from your computer")
        } else if mac.status == .connecting {
            ProgressView("Connecting to your computer")
        } else {
            ContentUnavailableView(mac.badge, systemImage: "moon.zzz", description: Text("Open Agetor on your computer, and leave it awake."))
        }
    }
}

/// Says what notifications are for before iOS asks, because it asks only once.
private struct NotificationOffer: View {
    let notifications: Notifications

    var body: some View {
        Section {
            VStack(alignment: .leading, spacing: 12) {
                Label("Know when an agent needs you", systemImage: "bell.badge").font(.headline)
                Text("Agetor can tell you when a task asks a question, waits for your approval or stops. Your computer encrypts what it says, so only this phone can read it.")
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
                ViewThatFits(in: .horizontal) {
                    HStack { buttons }
                    VStack(alignment: .leading) { buttons }
                }
            }
            .padding(.vertical, 4)
        }
    }

    @ViewBuilder private var buttons: some View {
        AsyncButton { await notifications.allow() } label: { Text("Turn on notifications") }.buttonStyle(.borderedProminent)
        AsyncButton { await notifications.notNow() } label: { Text("Not now") }.buttonStyle(.bordered)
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
    @Environment(\.dynamicTypeSize) private var size

    private var icon: String {
        switch entry.need {
        case .question: "questionmark.bubble"
        case .planPrompt, .plan: "list.bullet.clipboard"
        case .prompt, .permission, .action: "hand.raised"
        case .gate: "person.crop.circle.badge.checkmark"
        case .blocked: "exclamationmark.octagon"
        case .paused: "pause.circle"
        case .prepared: "play.circle"
        case .outside: "envelope.badge.shield.half.filled"
        }
    }

    var body: some View {
        // The largest text needs the whole width.
        let isLarge = size.isAccessibilitySize
        let layout = isLarge ? AnyLayout(VStackLayout(alignment: .leading, spacing: 6)) : AnyLayout(HStackLayout(alignment: .firstTextBaseline, spacing: 10))
        layout {
            NeedIcon(name: icon)
            VStack(alignment: .leading, spacing: 3) {
                Text(entry.title.visible).font(.body.weight(.medium)).lineLimit(isLarge ? 4 : 2)
                Text(entry.need.ask).font(.subheadline).foregroundStyle(.secondary).lineLimit(isLarge ? 4 : 2)
            }
            if !isLarge { Spacer(minLength: 8) }
            Ago(date: entry.since, mac: mac).font(.caption).foregroundStyle(.secondary)
        }
        .padding(.vertical, 2)
    }
}

/// A view of its own, because the row itself isn't told that it is selected: only what is in it.
private struct NeedIcon: View {
    let name: String
    @Environment(\.backgroundProminence) private var background

    var body: some View {
        Image(systemName: name)
            .frame(minWidth: 24)
            .foregroundStyle(background == .increased ? AnyShapeStyle(.primary) : AnyShapeStyle(.orange))
            .accessibilityHidden(true)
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
            .tint(.primary)
            .swipeActions {
                AsyncButton(role: .destructive) { try? await place.mac.dismiss(action, of: project) } label: { Text("Don't") }
            }
    }
}

struct TaskRow: View {
    let task: BoardTask
    let mac: MacModel
    @Environment(\.dynamicTypeSize) private var size

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack(alignment: .firstTextBaseline) {
                Text(task.title.visible).font(.body.weight(task.unread == true ? .semibold : .regular)).lineLimit(size.isAccessibilitySize ? 4 : 2)
                Spacer(minLength: 8)
                if task.unread == true {
                    Image(systemName: "circle.fill").font(.system(size: 8)).foregroundStyle(.tint).accessibilityLabel("Unread")
                }
            }
            ViewThatFits(in: .horizontal) {
                HStack { details }
                VStack(alignment: .leading, spacing: 2) { details }
            }
        }
        .padding(.vertical, 2)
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
