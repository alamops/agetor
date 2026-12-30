import SwiftUI

/// The lists of the app, at the bottom of them, in reach of a thumb.
struct Dock: View {
    @Binding var tab: Place.Tab
    /// How many things wait for the user.
    let asks: Int
    @Namespace private var space
    @Environment(\.isLively) private var isLively

    var body: some View {
        HStack(spacing: 2) {
            ForEach(Place.Tab.allCases) { item in
                let isChosen = item == tab
                Button { withAnimation(isLively ? .spring(duration: 0.38, bounce: 0.26) : nil) { tab = item } } label: {
                    VStack(spacing: 3) {
                        Image(systemName: isChosen ? item.icon + ".fill" : item.icon)
                            .font(.system(size: 19, weight: .semibold))
                            .contentTransition(.symbolEffect(.replace))
                            .symbolEffect(.bounce.up, options: .nonRepeating, value: isChosen)
                            .frame(height: 22)
                            .overlay(alignment: .topTrailing) {
                                if item == .inbox, asks > 0 {
                                    Text("\(asks)").font(.system(size: 11, weight: .bold).monospacedDigit()).foregroundStyle(Color.onAmber)
                                        .contentTransition(.numericText())
                                        .padding(.horizontal, 5)
                                        .frame(minWidth: 17, minHeight: 17)
                                        .background(.amber, in: .capsule)
                                        .offset(x: 13, y: -6)
                                        .transition(.scale.combined(with: .opacity))
                                }
                            }
                        Text(item.rawValue).font(.system(size: 11, weight: .semibold))
                    }
                    .foregroundStyle(isChosen ? AnyShapeStyle(.white) : AnyShapeStyle(.secondary))
                    .frame(maxWidth: .infinity)
                    .padding(.vertical, 9)
                    .background { if isChosen { Capsule().fill(.steel).matchedGeometryEffect(id: "chosen", in: space) } }
                    .contentShape(.capsule)
                }
                .buttonStyle(.press)
                .accessibilityLabel(item.rawValue)
                .accessibilityValue(item == .inbox && asks > 0 ? "\(asks) need you" : "")
                .accessibilityIdentifier("dock.\(item.rawValue)")
                .accessibilityAddTraits(isChosen ? .isSelected : [])
                .accessibilityShowsLargeContentViewer { Label(item.rawValue, systemImage: item.icon) }
            }
        }
        .padding(5)
        .glass(in: Capsule(), over: 0.55)
        .frame(maxWidth: 380)
        .padding(.horizontal, 28)
        .padding(.bottom, 4)
        .sensoryFeedback(.selection, trigger: tab)
        .animation(.spring(duration: 0.4, bounce: 0.35), value: asks)
    }
}

extension Place.Tab {
    fileprivate var icon: String {
        switch self {
        case .inbox: "tray"
        case .board: "rectangle.3.group"
        case .projects: "folder"
        }
    }
}
