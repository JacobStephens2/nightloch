// swift-tools-version: 6.0
import PackageDescription

let package = Package(
    name: "NightlochAgent",
    platforms: [
        .macOS(.v14),
    ],
    products: [
        .library(name: "NightlochCore", targets: ["NightlochCore"]),
        .executable(name: "nightlochd", targets: ["nightlochd"]),
        .executable(name: "nightloch-agent", targets: ["nightloch-agent"]),
    ],
    targets: [
        .target(
            name: "NightlochCore",
            dependencies: [],
            linkerSettings: [
                .linkedLibrary("sqlite3"),
            ]
        ),
        .executableTarget(
            name: "nightlochd",
            dependencies: ["NightlochCore"],
            linkerSettings: [
                .linkedFramework("IOKit"),
                .linkedFramework("SystemConfiguration"),
            ]
        ),
        .executableTarget(
            name: "nightloch-agent",
            dependencies: ["NightlochCore"],
            linkerSettings: [
                .linkedFramework("CoreGraphics"),
                .linkedFramework("CoreAudio"),
                .linkedFramework("ScreenCaptureKit"),
            ]
        ),
        .testTarget(
            name: "NightlochCoreTests",
            dependencies: ["NightlochCore"]
        ),
    ]
)
