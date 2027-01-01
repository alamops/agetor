import SwiftUI

/// The ring of the logo as an instrument: a dot goes round for each agent that works, and the middle glows while something waits for
/// the user. What it shows stands beside it in words.
struct Orbit: View {
    var asks = 0
    var works = 0
    @Environment(\.isLively) private var isLively

    var body: some View {
        // The glow is slow, and a phone can lie there with it for long.
        TimelineView(.animation(minimumInterval: works > 0 ? 1 / 30 : 1 / 10, paused: !isLively || (asks == 0 && works == 0))) { context in
            let time = context.date.timeIntervalSinceReferenceDate.truncatingRemainder(dividingBy: 86_400)
            Canvas { canvas, size in draw(on: canvas, size, at: time) }
        }
        .aspectRatio(1, contentMode: .fit)
        .accessibilityHidden(true)
    }

    private func draw(on canvas: GraphicsContext, _ size: CGSize, at time: Double) {
        let center = CGPoint(x: size.width / 2, y: size.height / 2)
        let half = min(size.width, size.height) / 2
        let ring = half * 0.86
        let line = max(1, half / 34)

        // The lines of a drawing board.
        var cross = Path()
        cross.move(to: CGPoint(x: center.x, y: center.y - half))
        cross.addLine(to: CGPoint(x: center.x, y: center.y + half))
        cross.move(to: CGPoint(x: center.x - half, y: center.y))
        cross.addLine(to: CGPoint(x: center.x + half, y: center.y))
        canvas.stroke(cross, with: .color(.accentColor.opacity(0.28)), style: StrokeStyle(lineWidth: line * 0.6, dash: [half / 14, half / 14]))

        if asks > 0 {
            let breath = 0.5 + 0.5 * sin(time * 2.1)
            let glow = half * (0.62 + 0.06 * breath)
            canvas.fill(
                Path(ellipseIn: CGRect(x: center.x - glow, y: center.y - glow, width: glow * 2, height: glow * 2)),
                with: .radialGradient(
                    Gradient(colors: [Tone.asks.light.opacity(0.42 + 0.14 * breath), Tone.asks.light.opacity(0)]), center: center, startRadius: 0, endRadius: glow))
        }

        let turn = works > 0 ? time * 0.12 : 0
        canvas.stroke(
            Self.gear(center, ring, turn), with: .linearGradient(Gradient(colors: [.accentColor, .accentColor.opacity(0.35)]), startPoint: CGPoint(x: center.x - half, y: center.y + half), endPoint: CGPoint(x: center.x + half, y: center.y - half)),
            style: StrokeStyle(lineWidth: line * 1.3, lineJoin: .round))

        let path = ring * 0.72
        if works > 0 {
            canvas.stroke(Path(ellipseIn: CGRect(x: center.x - path, y: center.y - path, width: path * 2, height: path * 2)), with: .color(.works.opacity(0.18)), lineWidth: line)
        }
        let dots = min(works, 6)
        for dot in 0..<dots {
            let angle = time * 1.35 + Double(dot) / Double(dots) * 2 * .pi
            let tail = min(1.5, 4.6 / Double(dots))
            for step in 0..<12 {
                let from = angle - tail * Double(step + 1) / 12
                var arc = Path()
                arc.addArc(center: center, radius: path, startAngle: .radians(from), endAngle: .radians(from + tail / 12 + 0.01), clockwise: false)
                canvas.stroke(arc, with: .color(.works.opacity(0.75 * (1 - Double(step) / 12))), style: StrokeStyle(lineWidth: line * 1.8))
            }
            let point = CGPoint(x: center.x + path * cos(angle), y: center.y + path * sin(angle))
            let radius = line * 2.6
            canvas.fill(Path(ellipseIn: CGRect(x: point.x - radius, y: point.y - radius, width: radius * 2, height: radius * 2)), with: .color(.works))
        }
    }

    /// A circle that turns into a gear for a quarter, as in the logo.
    private static func gear(_ center: CGPoint, _ radius: Double, _ turn: Double) -> Path {
        func point(_ degrees: Double, _ radius: Double) -> CGPoint {
            let angle = degrees * .pi / 180 + turn
            return CGPoint(x: center.x + radius * cos(angle), y: center.y + radius * sin(angle))
        }
        var path = Path()
        path.addArc(center: center, radius: radius, startAngle: .radians(turn), endAngle: .radians(turn + 280 * .pi / 180), clockwise: false)
        let teeth = 5, step = 80 / Double(teeth)
        for tooth in 0..<teeth {
            let start = 280 + Double(tooth) * step
            path.addLine(to: point(start + step * 0.08, radius * 0.88))
            path.addLine(to: point(start + step * 0.42, radius * 0.88))
            path.addLine(to: point(start + step * 0.54, radius))
            path.addLine(to: point(start + step, radius))
        }
        return path
    }
}

/// The logo in its ring, where the app speaks for itself.
struct Emblem: View {
    var works = 0

    var body: some View {
        Orbit(works: works)
            .overlay { GeometryReader { proxy in Image(.logo).resizable().scaledToFit().frame(width: proxy.size.width * 0.36).position(x: proxy.size.width / 2, y: proxy.size.height / 2) } }
            .accessibilityHidden(true)
    }
}

/// While something is read or opened on the Mac.
struct Waiting: View {
    let text: LocalizedStringKey

    var body: some View {
        VStack(spacing: 18) {
            Orbit(works: 1).frame(width: 120)
            Text(text).font(.subheadline.weight(.medium)).foregroundStyle(.secondary).multilineTextAlignment(.center)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .accessibilityElement(children: .combine)
    }
}
