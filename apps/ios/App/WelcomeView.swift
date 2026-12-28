import SwiftUI

/// What the app shows until a Mac is paired.
struct WelcomeView: View {
    var body: some View {
        ScrollView {
            VStack(spacing: 16) {
                Image(.logo)
                    .resizable()
                    .scaledToFit()
                    .frame(width: 96, height: 96)
                    .accessibilityHidden(true)
                Text("Agetor")
                    .font(.largeTitle.bold())
                    .accessibilityAddTraits(.isHeader)
                Text("See what the agents on your Mac need from you, and answer from your phone.")
                    .foregroundStyle(.secondary)
                    .multilineTextAlignment(.center)
            }
            .frame(maxWidth: 480)
            .padding(24)
            .frame(maxWidth: .infinity)
        }
        .defaultScrollAnchor(.center)
    }
}

#Preview { WelcomeView() }
