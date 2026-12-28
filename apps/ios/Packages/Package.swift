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
        .library(name: "AgetorSession", targets: ["AgetorSession"]),
        .library(name: "AgetorStore", targets: ["AgetorStore"]),
    ],
    targets: [
        .target(name: "AgetorCrypto"),
        .target(name: "AgetorModels", dependencies: ["AgetorCrypto"]),
        .target(name: "AgetorSession", dependencies: ["AgetorCrypto", "AgetorModels"]),
        .target(name: "AgetorStore", dependencies: ["AgetorCrypto", "AgetorModels"]),
        .testTarget(name: "AgetorCryptoTests", dependencies: ["AgetorCrypto"]),
        .testTarget(name: "AgetorModelsTests", dependencies: ["AgetorModels"]),
        .testTarget(name: "AgetorSessionTests", dependencies: ["AgetorSession"]),
        .testTarget(name: "AgetorStoreTests", dependencies: ["AgetorStore"]),
    ],
    swiftLanguageModes: [.v6]
)
