import SwiftUI

extension View {
    /// Something that stands on the canvas by itself. A tone colors its corner and its edge.
    func card(_ tone: Tone? = nil, isChosen: Bool = false, radius: CGFloat = 22) -> some View { modifier(Card(tone: tone, isChosen: isChosen, radius: radius)) }

    /// A row of a list that draws itself.
    func bareRow(above: CGFloat = 5, below: CGFloat = 5) -> some View {
        listRowInsets(EdgeInsets(top: above, leading: 16, bottom: below, trailing: 16)).listRowSeparator(.hidden).listRowBackground(Color.clear)
    }

    /// A list of cards.
    func cardList() -> some View { listStyle(.plain).scrollContentBackground(.hidden).environment(\.defaultMinListRowHeight, 1) }

    /// Floats over what scrolls. With `over` what is behind it shows less, so that small words on it stay readable.
    @ViewBuilder func glass(in shape: some InsettableShape, over: Double = 0) -> some View {
        if #available(iOS 26, *) {
            glassEffect(over > 0 ? .regular.tint(Color.canvas.opacity(over)) : .regular, in: shape)
        } else {
            background(.regularMaterial, in: shape).overlay { shape.strokeBorder(Color.hairline) }.shadow(color: .black.opacity(0.12), radius: 14, y: 6)
        }
    }

    /// A form or a list of settings.
    func formLook() -> some View { scrollContentBackground(.hidden).background { Sky() } }

    /// Stays at an edge while the rest scrolls under it, and what comes near it fades.
    @ViewBuilder func bar(_ edge: VerticalEdge, @ViewBuilder content: () -> some View) -> some View {
        if #available(iOS 26, *) {
            safeAreaBar(edge: edge, spacing: 0, content: content)
        } else {
            safeAreaInset(edge: edge, spacing: 0, content: content)
        }
    }

    /// A field to write in, on a card.
    func field() -> some View {
        textFieldStyle(.plain).padding(.horizontal, 14).padding(.vertical, 11).background(Color.inset, in: .rect(cornerRadius: 14, style: .continuous))
            .overlay { RoundedRectangle(cornerRadius: 14, style: .continuous).strokeBorder(Color.hairline) }
    }
}

private struct Card: ViewModifier {
    let tone: Tone?
    let isChosen: Bool
    let radius: CGFloat

    func body(content: Content) -> some View {
        let shape = RoundedRectangle(cornerRadius: radius, style: .continuous)
        content
            .background {
                shape.fill(Color.card)
                    .overlay { if let tone { shape.fill(LinearGradient(colors: [tone.light.opacity(0.17), tone.light.opacity(0.02)], startPoint: .topLeading, endPoint: UnitPoint(x: 0.75, y: 1))) } }
                    .shadow(color: Color(hex: 0x10203F).opacity(0.07), radius: 12, y: 5)
            }
            .overlay {
                if isChosen {
                    shape.strokeBorder(Color.accentColor, lineWidth: 2)
                } else if let tone {
                    shape.strokeBorder(LinearGradient(colors: [tone.light.opacity(0.75), tone.light.opacity(0.14)], startPoint: .topLeading, endPoint: .bottomTrailing))
                } else {
                    shape.strokeBorder(Color.hairline)
                }
            }
            .contentShape(shape)
    }
}

/// A form of cards.
struct CardForm<Content: View>: View {
    @ViewBuilder let content: Content

    var body: some View { Form { Group { content }.listRowBackground(Color.card).listRowSeparatorTint(.hairline).tint(.accentColor) }.formLook() }
}

/// A list of settings and choices, of cards.
struct CardRows<Content: View>: View {
    @ViewBuilder let content: Content

    var body: some View { List { Group { content }.listRowBackground(Color.card).listRowSeparatorTint(.hairline).tint(.accentColor) }.formLook() }
}

/// Behind the lists: the canvas with a light at its top, warmer while something waits for the user.
struct Sky: View {
    var asks = false

    var body: some View {
        ZStack {
            Color.canvas
            GeometryReader { proxy in
                let width = proxy.size.width
                light(Tone.accent.light.opacity(0.26), width * 0.95).position(x: width * 0.05, y: 0)
                light(Tone.works.light.opacity(0.12), width * 0.8).position(x: width * 0.75, y: 190)
                light(Tone.asks.light.opacity(asks ? 0.2 : 0), width * 0.6).position(x: width * 1.02, y: 150)
            }
        }
        .animation(.easeInOut(duration: 1.2), value: asks)
        .ignoresSafeArea()
        .accessibilityHidden(true)
    }

    private func light(_ color: Color, _ radius: CGFloat) -> some View {
        RadialGradient(colors: [color, color.opacity(0)], center: .center, startRadius: 0, endRadius: radius).frame(width: radius * 2, height: radius * 2)
    }
}

/// The sign of a thing, on a tile.
struct Tile: View {
    enum Look { case quiet, amber, steel }

    let icon: String
    var tone = Tone.accent
    var look = Look.quiet
    var base: CGFloat = 40
    @ScaledMetric private var scale = 1.0

    var body: some View {
        // The largest text would make it as wide as the screen.
        let size = base * min(scale, 1.5)
        let shape = RoundedRectangle(cornerRadius: size * 0.31, style: .continuous)
        Image(systemName: icon)
            .font(.system(size: size * 0.44, weight: .semibold))
            .foregroundStyle(look == .quiet ? tone.ink : look == .amber ? .onAmber : .white)
            .frame(width: size, height: size)
            .background {
                switch look {
                case .quiet: shape.fill(tone.light.opacity(0.17))
                case .amber: shape.fill(.amber).shadow(color: Color(hex: 0xF59A1B).opacity(0.35), radius: 7, y: 3)
                case .steel: shape.fill(.steel).shadow(color: Color(hex: 0x1449B8).opacity(0.3), radius: 7, y: 3)
                }
            }
            .accessibilityHidden(true)
    }
}

/// The name of a part of a screen, and how many there are.
struct PartTitle: View {
    let text: String
    var count: Int?
    var tone = Tone.quiet

    var body: some View {
        HStack(spacing: 8) {
            Text(text).font(.part)
            if let count {
                Text("\(count)")
                    .font(.caption.weight(.bold).monospacedDigit())
                    .foregroundStyle(tone.ink)
                    .contentTransition(.numericText())
                    .padding(.horizontal, 7)
                    .padding(.vertical, 2)
                    .background(tone.light.opacity(0.18), in: .capsule)
            }
            Spacer(minLength: 0)
        }
        .accessibilityElement(children: .combine)
        .accessibilityAddTraits(.isHeader)
    }
}

/// The one thing to do, or one of the others beside it.
struct ActionStyle: ButtonStyle {
    let isMain: Bool
    @Environment(\.isEnabled) private var isEnabled

    func makeBody(configuration: Configuration) -> some View {
        let shape = RoundedRectangle(cornerRadius: 15, style: .continuous)
        configuration.label
            .font(.body.weight(.semibold))
            .multilineTextAlignment(.center)
            .foregroundStyle(isMain && isEnabled ? AnyShapeStyle(.white) : AnyShapeStyle(isEnabled ? (configuration.role == .destructive ? Color.bad : Color.accentColor) : Color.secondary))
            .padding(.horizontal, 16)
            .padding(.vertical, 13)
            .background {
                if isMain, isEnabled {
                    shape.fill(.steel).shadow(color: Color(hex: 0x1449B8).opacity(0.32), radius: 9, y: 4)
                } else {
                    let tone = configuration.role == .destructive ? Tone.bad : .accent
                    shape.fill(Color.card).overlay { shape.fill(isEnabled ? tone.light.opacity(0.14) : Color.inset) }.overlay { shape.strokeBorder(isEnabled ? tone.light.opacity(0.22) : Color.hairline) }
                }
            }
            .contentShape(shape)
            .scaleEffect(configuration.isPressed ? 0.965 : 1)
            .brightness(configuration.isPressed ? -0.04 : 0)
            .animation(.spring(duration: 0.28, bounce: 0.4), value: configuration.isPressed)
            .animation(.snappy, value: isEnabled)
    }
}

extension ButtonStyle where Self == ActionStyle {
    static var main: ActionStyle { ActionStyle(isMain: true) }
    static var other: ActionStyle { ActionStyle(isMain: false) }
}
