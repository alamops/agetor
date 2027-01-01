import AgetorFeatures
import SwiftUI

/// What the app shows until a Mac is paired.
struct WelcomeView: View {
    let app: AppModel
    @State private var isPairing = false
    @State private var start = Date.now

    var body: some View {
        ScrollView {
            VStack(spacing: 16) {
                Emblem(works: 3).frame(width: 250).padding(.bottom, 12).enters(0, since: start)
                Text("Agetor")
                    .font(.largeTitle.weight(.bold).width(.expanded))
                    .accessibilityAddTraits(.isHeader)
                    .enters(2, since: start)
                Text("See what the agents on your computer need from you, and answer from your phone.")
                    .foregroundStyle(.secondary)
                    .multilineTextAlignment(.center)
                    .enters(3, since: start)
                VStack(spacing: 12) {
                    Button { isPairing = true } label: { Text("Pair a computer").frame(maxWidth: .infinity) }
                        .buttonStyle(.main)
                    AsyncButton { await app.showDemo() } label: { Text("Try the demo").frame(maxWidth: .infinity) }
                        .buttonStyle(.other)
                }
                .frame(maxWidth: 320)
                .padding(.top, 16)
                .enters(5, since: start)
            }
            .frame(maxWidth: 480)
            .padding(24)
            .frame(maxWidth: .infinity)
        }
        .defaultScrollAnchor(.center)
        .background { Sky() }
        .sheet(isPresented: $isPairing) { PairingView(app: app) }
    }
}
