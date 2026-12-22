import Foundation

/// What the app and its Share extension have in common on the device.
enum AppGroup {
    static let identifier = Bundle.main.object(forInfoDictionaryKey: "VelocityAppGroup") as? String ?? ""

    static let defaults = UserDefaults(suiteName: identifier) ?? .standard

    static let isAvailable = FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: identifier) != nil

    /// Falls back to the app's own folder when signing left the group out; the app still works,
    /// only the Share extension can't reach it.
    static func folder(_ name: String) -> URL {
        let base = FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: identifier)
            ?? FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
        var url = base.appendingPathComponent(name, isDirectory: true)
        try? FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
        // Nothing here is the only copy of anything, so it needn't fill up backups.
        var values = URLResourceValues()
        values.isExcludedFromBackup = true
        try? url.setResourceValues(values)
        return url
    }

    static func uploads(for storageKey: String) -> URL { folder("Uploads/\(storageKey)") }
}

enum Preference {
    static let appLock = "appLock"
    static let allowInsecureLocal = "allowInsecureLocal"
    static let lastServer = "lastServer"
    static let lastUsername = "lastUsername"
    static let hasLaunched = "hasLaunched"
    static let lastShareFolder = "lastShareFolder"
    static let uploadsOverCellular = "uploadsOverCellular"
    static let downloadsOverCellular = "downloadsOverCellular"
    static let appearance = "appearance"
    static let browseAsGrid = "browseAsGrid"
    static let sortOrder = "sortOrder"

    static func registerDefaults() {
        AppGroup.defaults.register(defaults: [uploadsOverCellular: true, downloadsOverCellular: true])
    }
}
