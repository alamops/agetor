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
        .library(name: "AgetorFeatures", targets: ["AgetorFeatures"]),
    ],
    dependencies: [
        // The only one that the app has.
        .package(url: "https://github.com/swiftlang/swift-markdown.git", exact: "0.9.0")
    ],
    targets: [
        .target(name: "AgetorCrypto"),
        .target(name: "AgetorModels", dependencies: ["AgetorCrypto"]),
        .target(name: "AgetorSession", dependencies: ["AgetorCrypto", "AgetorModels"]),
        .target(name: "AgetorStore", dependencies: ["AgetorCrypto", "AgetorModels"]),
        .target(
            name: "AgetorFeatures",
            dependencies: ["AgetorCrypto", "AgetorModels", "AgetorSession", "AgetorStore", .product(name: "Markdown", package: "swift-markdown")]),
        .testTarget(name: "AgetorCryptoTests", dependencies: ["AgetorCrypto"]),
        .testTarget(name: "AgetorModelsTests", dependencies: ["AgetorModels"]),
        .testTarget(name: "AgetorSessionTests", dependencies: ["AgetorSession"]),
        .testTarget(name: "AgetorStoreTests", dependencies: ["AgetorStore"]),
        .testTarget(name: "AgetorFeaturesTests", dependencies: ["AgetorFeatures"]),
    ],
    swiftLanguageModes: [.v6]
)
