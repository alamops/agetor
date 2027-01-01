import AgetorFeatures
import SwiftUI

extension Transcript.Row {
    /// Something that the agent did on the way, not what it says.
    var isActivity: Bool {
        switch content {
        case .thinking, .tool: true
        default: false
        }
    }

    var isUsers: Bool { if case .user = content { true } else { false } }
}

extension TaskModel {
    /// An agent is at it, and waits for nobody.
    var isWorking: Bool { if case .running = status { cards.isEmpty } else { false } }
}

/// The sign of something that the agent did, with the line of a drawing board from the one above.
struct ActivityMark: View {
    let icon: String
    var isJoined = false
    var isRunning = false
    var hasFailed = false
    @ScaledMetric(relativeTo: .footnote) private var scale = 1.0

    var body: some View {
        let size = 28 * min(scale, 1.5)
        let tone: Tone = hasFailed ? .bad : isRunning ? .works : .accent
        Image(systemName: icon)
            .font(.system(size: size * 0.42, weight: .semibold))
            .foregroundStyle(tone.ink)
            .frame(width: size, height: size)
            .background(tone.light.opacity(0.15), in: .circle)
            .overlay { if isRunning { Spinner() } }
            .background(alignment: .top) {
                if isJoined {
                    Line().stroke(Color.accentColor.opacity(0.4), style: StrokeStyle(lineWidth: 1.2, dash: [3, 3])).frame(width: 1.2, height: Self.gap).offset(y: -Self.gap)
                }
            }
            .animation(.snappy, value: isRunning)
    }

    /// What is between two rows, with the room around their labels.
    private static let gap = 18.0

    private struct Line: Shape {
        func path(in rect: CGRect) -> Path {
            Path { path in
                path.move(to: CGPoint(x: rect.midX, y: rect.minY))
                path.addLine(to: CGPoint(x: rect.midX, y: rect.maxY))
            }
        }
    }
}

struct ActivityStyle: DisclosureGroupStyle {
    func makeBody(configuration: Configuration) -> some View {
        VStack(alignment: .leading, spacing: 0) {
            Button { withAnimation(.snappy(duration: 0.32)) { configuration.isExpanded.toggle() } } label: {
                HStack(spacing: 8) {
                    configuration.label
                    Spacer(minLength: 0)
                    Image(systemName: "chevron.right").font(.caption2.weight(.bold)).foregroundStyle(.tertiary)
                        .rotationEffect(.degrees(configuration.isExpanded ? 90 : 0))
                        .accessibilityHidden(true)
                }
                .padding(.vertical, 2)
                .contentShape(.rect)
            }
            .buttonStyle(.press)
            .accessibilityValue(configuration.isExpanded ? "Open" : "Closed")
            if configuration.isExpanded { configuration.content.padding(.top, 8).padding(.leading, 38).transition(.opacity.combined(with: .offset(y: -8))) }
        }
    }
}

extension DisclosureGroupStyle where Self == ActivityStyle {
    static var activity: ActivityStyle { ActivityStyle() }
}

/// Stands at the end of the chat while the agent is at it.
struct Working: View {
    @Environment(\.isLively) private var isLively

    var body: some View {
        HStack(spacing: 10) {
            Orbit(works: 2).frame(width: 34)
            // An animation that repeats takes a change of its place with it.
            TimelineView(.animation(minimumInterval: 1 / 20, paused: !isLively)) { context in
                Text("Working").font(.footnote.weight(.semibold)).foregroundStyle(Color.works)
                    .opacity(isLively ? 0.75 + 0.25 * cos(context.date.timeIntervalSinceReferenceDate.truncatingRemainder(dividingBy: 86_400) * 2.8) : 1)
            }
        }
        .accessibilityElement(children: .combine)
    }
}
