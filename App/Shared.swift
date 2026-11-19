import Foundation
import SafariServices

// Shared by the macOS and iOS apps: what the extensions are, their state, and the rule stats.

enum AppInfo {
    /// Display name from project.conf ("Sift"), via the generated Info.plist.
    static var name: String {
        Bundle.main.object(forInfoDictionaryKey: "CFBundleDisplayName") as? String
            ?? Bundle.main.object(forInfoDictionaryKey: "CFBundleName") as? String ?? "Sift"
    }
    static var version: String {
        Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? ""
    }
    /// Extension bundle IDs derive from the app's own, so any bundle ID prefix works.
    static var bundleID: String { Bundle.main.bundleIdentifier ?? "io.github.sift" }
    static var advancedID: String { "\(bundleID).Advanced" }
    static var reloadNotification: Notification.Name { Notification.Name("\(bundleID).reloadBlockers") }
}

/// One Safari content blocker. `key` matches its folder in Blockers/ and its name in stats.json.
struct Blocker: Identifiable, Hashable {
    let key: String
    let title: String
    let detail: String
    let symbol: String
    var id: String { "\(AppInfo.bundleID).\(key)Blocker" }
    var safariName: String { "\(AppInfo.name) – \(key)" }
}

let blockers: [Blocker] = [
    Blocker(key: "Ads", title: "Ads", detail: "Banner, video and pop-up ads", symbol: "megaphone"),
    Blocker(key: "Privacy", title: "Trackers", detail: "Analytics and tracking scripts", symbol: "eye.slash"),
    Blocker(key: "Security", title: "Malware & scams", detail: "Phishing, malware and crypto-mining sites", symbol: "lock.shield"),
    Blocker(key: "Cookies", title: "Cookie banners", detail: "Consent pop-ups and cookie notices", symbol: "hand.raised"),
    Blocker(key: "Annoyances", title: "Annoyances", detail: "Newsletter pop-ups, chat and social widgets", symbol: "bell.slash"),
    Blocker(key: "Regional", title: "German sites", detail: "Extra rules for German-language sites", symbol: "globe.europe.africa"),
    Blocker(key: "DNS", title: "Tracking servers", detail: "Telemetry and tracking domains (HaGeZi)", symbol: "network"),
    Blocker(key: "Custom", title: "Your rules", detail: "Your own filters from my-filters.txt", symbol: "slider.horizontal.3"),
]

enum ExtState: Equatable {
    case unknown, on, off, error(String)
    var isOn: Bool { self == .on }
    var isError: Bool { if case .error = self { return true } else { return false } }
}

/// Written by the rule compiler (converter/) next to the rules it compiled.
struct Stats: Decodable {
    struct BlockerStats: Decodable { let name: String; let rules: Int }
    struct Scriptlets: Decodable { let calls: Int; let sites: Int }
    struct Cosmetic: Decodable { let filters: Int; let sites: Int }
    struct ListInfo: Decodable, Identifiable {
        let name: String
        let version: String
        var id: String { name }
    }
    let generated: TimeInterval
    let blockers: [BlockerStats]
    let scriptlets: Scriptlets
    let cosmetic: Cosmetic
    let totalRules: Int
    let lists: [ListInfo]

    var generatedDate: Date { Date(timeIntervalSince1970: generated) }
    var ageInDays: Int { max(0, Calendar.current.dateComponents([.day], from: generatedDate, to: Date()).day ?? 0) }
    func rules(for blocker: Blocker) -> Int? { blockers.first { $0.name == blocker.key }?.rules }

    static func load() -> Stats? {
        guard let url = Bundle.main.url(forResource: "stats", withExtension: "json"),
              let data = try? Data(contentsOf: url) else { return nil }
        return try? JSONDecoder().decode(Stats.self, from: data)
    }
}

/// Overall state shown at the top of both apps.
enum Overall: Equatable {
    case checking, protected, partial(on: Int, of: Int), off, problem

    static func from(blockers states: [ExtState], advanced: ExtState?) -> Overall {
        let all = states + (advanced.map { [$0] } ?? [])
        if all.contains(.unknown) { return .checking }
        if all.contains(where: \.isError) { return .problem }
        let on = all.filter(\.isOn).count
        if on == all.count { return .protected }
        return on == 0 ? .off : .partial(on: on, of: all.count)
    }
}

enum BlockerControl {
    /// Right after an install or a reload Safari briefly answers "no extension found"
    /// (SFErrorDomain 1); ask again a few times before showing an error.
    static func state(of id: String) async -> ExtState {
        var result = await stateOnce(of: id)
        for _ in 0..<3 where result.isError {
            try? await Task.sleep(nanoseconds: 1_500_000_000)
            result = await stateOnce(of: id)
        }
        return result
    }

    private static func stateOnce(of id: String) async -> ExtState {
        await withCheckedContinuation { cont in
            SFContentBlockerManager.getStateOfContentBlocker(withIdentifier: id) { state, error in
                if let error {
                    cont.resume(returning: .error(error.localizedDescription))
                } else {
                    cont.resume(returning: (state?.isEnabled ?? false) ? .on : .off)
                }
            }
        }
    }

    /// One reload with a timeout, so a hung Safari helper can't leave the app spinning forever.
    static func reload(_ id: String, timeout: TimeInterval) async -> String? {
        await withCheckedContinuation { (cont: CheckedContinuation<String?, Never>) in
            let lock = NSLock()
            var done = false
            func finish(_ value: String?) {
                lock.lock(); defer { lock.unlock() }
                if done { return }
                done = true
                cont.resume(returning: value)
            }
            SFContentBlockerManager.reloadContentBlocker(withIdentifier: id) { error in
                finish(error.map { e in
                    let ns = e as NSError
                    return "\(ns.localizedDescription) [\(ns.domain) \(ns.code)]"
                })
            }
            DispatchQueue.global().asyncAfter(deadline: .now() + timeout) {
                finish("Safari did not answer within \(Int(timeout)) s")
            }
        }
    }

    /// Recompiles the given blockers in Safari; returns one message per blocker that failed.
    static func reloadAll(_ list: [Blocker]) async -> [String] {
        var errors: [String] = []
        for b in list {
            var err: String?
            // Right after an install Safari's helper connection can drop (SFErrorDomain 3,
            // NSCocoaErrorDomain 4097/4099). Those are transient, so retry before reporting.
            for attempt in 1...3 {
                err = await reload(b.id, timeout: 60)
                if err == nil || attempt == 3 { break }
                try? await Task.sleep(nanoseconds: 2_000_000_000)
            }
            if let err { errors.append("\(b.title): \(err)") }
        }
        return errors
    }
}
