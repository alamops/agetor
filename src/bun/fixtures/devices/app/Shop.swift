import OSLog
import SwiftUI

/// A name, a button, and what came of them.
@main
struct Shop: App {
  @State private var name = ""
  @State private var said = "Nothing paid yet"

  var body: some Scene {
    WindowGroup {
      VStack(spacing: 24) {
        TextField("Name", text: $name)
        Button("Pay $54.00") {
          said = "Paid by \(name)"
          Logger(subsystem: "com.acme.shop", category: "shop").notice("paid by \(name, privacy: .public)")
          print("paid by \(name)")
        }
        .accessibilityIdentifier("pay")
        Text(said)
      }
      .padding(40)
    }
  }
}
