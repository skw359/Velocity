// swift-tools-version: 6.0
import PackageDescription

let package = Package(
    name: "VelocityKit",
    platforms: [.iOS(.v17), .macOS(.v14)],
    products: [
        .library(name: "VelocityKit", targets: ["VelocityKit"]),
    ],
    targets: [
        .target(name: "VelocityKit"),
        .testTarget(name: "VelocityKitTests", dependencies: ["VelocityKit"]),
    ]
)
