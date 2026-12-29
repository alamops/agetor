import SwiftUI

/// Makes the window dark behind a question, which iOS shows with nothing behind it.
@MainActor @Observable final class Backdrop {
    fileprivate var questions: Set<UUID> = []
}

extension View {
    /// For the root of a window and of each sheet that asks something: what gets dark, bars included.
    func darkened() -> some View { modifier(Darkened()) }

    /// For what has the question on it.
    func darkens(while isAsking: Bool) -> some View { modifier(Darkens(isAsking: isAsking)) }
}

private struct Darkened: ViewModifier {
    @Environment(Backdrop.self) private var backdrop: Backdrop?

    func body(content: Content) -> some View {
        let isDark = backdrop?.questions.isEmpty == false
        content
            .overlay {
                Color.black.opacity(isDark ? 0.45 : 0).ignoresSafeArea().allowsHitTesting(false).accessibilityHidden(true)
                    .animation(.easeOut(duration: 0.2), value: isDark)
            }
    }
}

private struct Darkens: ViewModifier {
    let isAsking: Bool
    @Environment(Backdrop.self) private var backdrop: Backdrop?
    @State private var id = UUID()

    func body(content: Content) -> some View {
        content
            .onChange(of: isAsking, initial: true) {
                if isAsking { backdrop?.questions.insert(id) } else { stop() }
            }
            // What asked is gone, for example with a task that was deleted.
            .onDisappear { stop() }
    }

    /// Changes nothing when nothing was asked, or every window would be drawn again as each screen comes.
    private func stop() { if backdrop?.questions.contains(id) == true { backdrop?.questions.remove(id) } }
}
