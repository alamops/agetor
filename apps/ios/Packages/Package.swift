// swift-tools-version: 6.0
import PackageDescription

// The app's own code, as libraries (docs/architecture/companion-ios.md). They also build for macOS, so that `swift test` runs
// without a simulator.
let package = Package(
    name: "AgetorPackages",
    platforms: [.iOS(.v18), .macOS(.v15)],
    products: [
        .library(name: "AgetorCrypto", targets: ["AgetorCrypto"]),
        .library(name: "AgetorModels", targets: ["AgetorModels"]),
    ],
    targets: [
        .target(name: "AgetorCrypto"),
        .target(name: "AgetorModels", dependencies: ["AgetorCrypto"]),
        .testTarget(name: "AgetorCryptoTests", dependencies: ["AgetorCrypto"]),
        .testTarget(name: "AgetorModelsTests", dependencies: ["AgetorModels"]),
    ],
    swiftLanguageModes: [.v6]
)
