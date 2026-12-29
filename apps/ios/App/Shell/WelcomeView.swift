import AgetorFeatures
import SwiftUI

/// What the app shows until a Mac is paired.
struct WelcomeView: View {
    let app: AppModel
    @State private var isPairing = false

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
                Text("See what the agents on your computer need from you, and answer from your phone.")
                    .foregroundStyle(.secondary)
                    .multilineTextAlignment(.center)
                VStack(spacing: 12) {
                    Button { isPairing = true } label: { Text("Pair a computer").frame(maxWidth: .infinity) }
                        .buttonStyle(.borderedProminent)
                    AsyncButton { await app.showDemo() } label: { Text("Try the demo").frame(maxWidth: .infinity) }
                        .buttonStyle(.bordered)
                }
                .controlSize(.large)
                .frame(maxWidth: 320)
                .padding(.top, 16)
            }
            .frame(maxWidth: 480)
            .padding(24)
            .frame(maxWidth: .infinity)
        }
        .defaultScrollAnchor(.center)
        .sheet(isPresented: $isPairing) { PairingView(app: app) }
    }
}
