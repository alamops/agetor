import Combine
import SwiftUI

extension EnvironmentValues {
    /// Whether something may move without end: not when the user wants less motion or saves power, nor behind another app.
    @Entry var isLively = true
    /// Whether the window has room for a task beside the lists. A column can't tell: it is always a narrow one.
    @Entry var isWide = false
}

extension View {
    /// For the root of a window.
    func livens() -> some View { modifier(Livens()) }

    /// Comes in with the list it is in, one after the other. A row that is scrolled to later is just there.
    func enters(_ index: Int, since start: Date) -> some View { modifier(Enters(index: index, start: start)) }

    /// A message that comes while the user looks.
    func arrives(_ isNew: Bool, from anchor: UnitPoint = .bottomLeading) -> some View { modifier(Arrives(isNew: isNew, anchor: anchor)) }
}

private struct Livens: ViewModifier {
    @Environment(\.accessibilityReduceMotion) private var wantsLess
    @Environment(\.scenePhase) private var phase
    @State private var savesPower = ProcessInfo.processInfo.isLowPowerModeEnabled

    private var isStill: Bool {
        #if DEBUG
            Seam.isStill
        #else
            false
        #endif
    }

    func body(content: Content) -> some View {
        content
            .environment(\.isLively, !wantsLess && !savesPower && phase == .active && !isStill)
            .onReceive(NotificationCenter.default.publisher(for: .NSProcessInfoPowerStateDidChange).receive(on: DispatchQueue.main)) { _ in
                savesPower = ProcessInfo.processInfo.isLowPowerModeEnabled
            }
    }
}

private struct Enters: ViewModifier {
    let index: Int
    let start: Date
    @State private var isThere: Bool
    @Environment(\.isLively) private var isLively

    init(index: Int, start: Date) {
        self.index = index
        self.start = start
        _isThere = State(initialValue: Self.isOver(start))
    }

    private static func isOver(_ start: Date) -> Bool { Date.now.timeIntervalSince(start) > 0.8 }

    func body(content: Content) -> some View {
        content
            .opacity(isThere ? 1 : 0)
            .offset(y: isThere || !isLively ? 0 : 26)
            .scaleEffect(isThere || !isLively ? 1 : 0.96)
            .onAppear {
                guard !isThere else { return }
                // A list makes some rows before they are on screen. Whoever scrolls to one doesn't wait for it.
                if Self.isOver(start) { return isThere = true }
                withAnimation(.spring(duration: 0.5, bounce: 0.24).delay(Double(min(index, 9)) * 0.045)) { isThere = true }
            }
    }
}

private struct Arrives: ViewModifier {
    let anchor: UnitPoint
    @State private var isThere: Bool
    @Environment(\.isLively) private var isLively

    init(isNew: Bool, anchor: UnitPoint) {
        self.anchor = anchor
        _isThere = State(initialValue: !isNew)
    }

    func body(content: Content) -> some View {
        content
            .opacity(isThere ? 1 : 0)
            .scaleEffect(isThere || !isLively ? 1 : 0.9, anchor: anchor)
            .offset(y: isThere || !isLively ? 0 : 18)
            .onAppear { if !isThere { withAnimation(.spring(duration: 0.45, bounce: 0.28)) { isThere = true } } }
    }
}

/// Gives way under the finger.
struct PressStyle: ButtonStyle {
    /// Not for a button that draws itself what it is like when it is off.
    var fades = true
    @Environment(\.isEnabled) private var isEnabled

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .scaleEffect(configuration.isPressed ? 0.965 : 1)
            .opacity(fades && !isEnabled ? 0.4 : configuration.isPressed ? 0.85 : 1)
            .animation(.spring(duration: 0.28, bounce: 0.4), value: configuration.isPressed)
    }
}

extension ButtonStyle where Self == PressStyle {
    static var press: PressStyle { PressStyle() }
}

extension AnyTransition {
    /// Grows out of a place, or only fades in for who wants less motion.
    static func grows(_ isLively: Bool, _ scale: Double, from anchor: UnitPoint = .center) -> AnyTransition {
        isLively ? .scale(scale: scale, anchor: anchor).combined(with: .opacity) : .opacity
    }
}

/// A light that runs along an edge while an agent works.
struct Beam: View {
    @Environment(\.isLively) private var isLively

    var body: some View {
        TimelineView(.animation(minimumInterval: 1 / 30, paused: !isLively)) { context in
            Canvas { canvas, size in
                let turn = context.date.timeIntervalSinceReferenceDate.remainder(dividingBy: 2.2) / 2.2 + 0.5
                let width = size.width * 0.45
                let start = isLively ? -width + (size.width + width) * turn : (size.width - width) / 2
                let light = Gradient(colors: [Tone.works.light.opacity(0), Tone.works.light, Tone.works.light.opacity(0)])
                canvas.fill(
                    Path(CGRect(x: start, y: 0, width: width, height: size.height)),
                    with: .linearGradient(light, startPoint: CGPoint(x: start, y: 0), endPoint: CGPoint(x: start + width, y: 0)))
            }
        }
        .frame(height: 2)
        .accessibilityHidden(true)
    }
}

/// An arc that goes round while something runs.
struct Spinner: View {
    var color = Color.works
    var width: CGFloat = 1.8
    @Environment(\.isLively) private var isLively

    var body: some View {
        TimelineView(.animation(minimumInterval: 1 / 30, paused: !isLively)) { context in
            Circle()
                .trim(from: 0, to: 0.68)
                .stroke(AngularGradient(colors: [color.opacity(0), color], center: .center, startAngle: .zero, endAngle: .degrees(245)), style: StrokeStyle(lineWidth: width, lineCap: .round))
                .rotationEffect(.degrees(context.date.timeIntervalSinceReferenceDate.remainder(dividingBy: 1.1) / 1.1 * 360))
                .padding(width / 2)
        }
        .accessibilityHidden(true)
    }
}

/// How much of something is done.
struct ProgressLine: View {
    let part: Double
    private let color = Tone.works.light

    var body: some View {
        Capsule().fill(color.opacity(0.2))
            .overlay {
                GeometryReader { proxy in
                    Capsule().fill(LinearGradient(colors: [color.opacity(0.65), color], startPoint: .leading, endPoint: .trailing))
                        .frame(width: max(proxy.size.height, proxy.size.width * min(max(part, 0), 1)))
                }
            }
            .frame(height: 5)
            .animation(.spring(duration: 0.7), value: part)
            .accessibilityHidden(true)
    }
}
