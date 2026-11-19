#if os(macOS)
import AppKit
#else
import UIKit
#endif
import SafariServices

/// Native side of the "Advanced" web extension.
///
/// The background script sends {type: "setPaused", sites: [...]} when a site is paused or
/// resumed in the popup. We store the list where the content blockers can read it and ask
/// Safari to reload them, so a paused site gets no blocking at all (not only no scriptlets).
final class SafariWebExtensionHandler: NSObject, NSExtensionRequestHandling {
    func beginRequest(with context: NSExtensionContext) {
        let item = context.inputItems.first as? NSExtensionItem
        let message = item?.userInfo?[SFExtensionMessageKey] as? [String: Any]
        guard let message, message["type"] as? String == "setPaused" else {
            reply(context, ["ok": true])
            return
        }
        #if !os(macOS)
        // iOS gives extensions no folder they can share without an App Group, so the content
        // blockers can't learn about paused sites. Scriptlets, element hiding and network rules
        // are already paused by the extension itself.
        reply(context, ["ok": false, "notSupported": true,
                        "error": "On iPhone/iPad, also tap aA → Turn Off Content Blockers to pause the content blockers here."])
        return
        #else
        let sites = (message["sites"] as? [String] ?? [])
            .map { $0.lowercased() }
            .filter { $0.range(of: "^[a-z0-9.-]+$", options: .regularExpression) != nil }
        do {
            let data = try JSONSerialization.data(withJSONObject: Array(Set(sites)).sorted())
            try data.write(to: Self.pausedFileURL, options: .atomic)
        } catch {
            reply(context, ["ok": false, "error": "Could not save paused sites: \(error.localizedDescription)"])
            return
        }
        Self.reloadContentBlockers { errors in
            if !errors.isEmpty {
                // Some Safari versions only let the app itself trigger a reload: ask it to.
                Self.askAppToReload()
            }
            self.reply(context, ["ok": errors.isEmpty, "errors": errors])
        }
        #endif
    }

    private func reply(_ context: NSExtensionContext, _ payload: [String: Any]) {
        let response = NSExtensionItem()
        response.userInfo = [SFExtensionMessageKey: payload]
        context.completeRequest(returningItems: [response], completionHandler: nil)
    }

    #if os(macOS)
    static var pausedFileURL: URL {
        var home = NSHomeDirectory()   // inside the sandbox this is the container, not the real home
        if let pw = getpwuid(getuid()), let dir = pw.pointee.pw_dir {
            home = String(cString: dir)
        }
        return URL(fileURLWithPath: home)
            .appendingPathComponent("Library/Application Support")
            .appendingPathComponent(Bundle.main.object(forInfoDictionaryKey: "AppSharedFolder") as? String ?? "Sift")
            .appendingPathComponent("paused-sites.json")
    }

    /// The content blockers' bundle IDs: the app's ID plus a fixed suffix each (see Blockers/).
    /// (Listing the app's PlugIns folder isn't allowed from inside the extension's sandbox.)
    static let blockerKeys = ["Ads", "Privacy", "Security", "Cookies", "Annoyances", "Regional", "DNS", "Custom"]
    static func contentBlockerIDs() -> [String] {
        blockerKeys.map { "\(appBundleID).\($0)Blocker" }
    }

    static func reloadContentBlockers(completion: @escaping ([String]) -> Void) {
        let ids = contentBlockerIDs()
        let group = DispatchGroup()
        let lock = NSLock()
        var errors: [String] = []
        for id in ids {
            group.enter()
            SFContentBlockerManager.reloadContentBlocker(withIdentifier: id) { error in
                if let error {
                    let ns = error as NSError
                    lock.lock()
                    errors.append("\(id.components(separatedBy: ".").last ?? id): \(ns.domain) \(ns.code)")
                    lock.unlock()
                }
                group.leave()
            }
        }
        group.notify(queue: .main) { completion(ids.isEmpty ? ["no content blockers found"] : errors) }
    }

    /// The containing app's bundle ID: ours minus the trailing ".Advanced".
    static var appBundleID: String {
        let id = Bundle.main.bundleIdentifier ?? ""
        return id.hasSuffix(".Advanced") ? String(id.dropLast(".Advanced".count)) : id
    }

    /// Fallback: the containing app reloads the blockers (it listens for this notification
    /// while running, and reloads then quits when started with --reload-and-quit).
    static func askAppToReload() {
        DistributedNotificationCenter.default().postNotificationName(
            Notification.Name(appBundleID + ".reloadBlockers"), object: nil, userInfo: nil,
            deliverImmediately: true)
        // .../Sift.app/Contents/PlugIns/Advanced.appex -> .../Sift.app
        let app = Bundle.main.bundleURL.deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
        let config = NSWorkspace.OpenConfiguration()
        config.activates = false
        config.addsToRecentItems = false
        config.arguments = ["--reload-and-quit"]
        NSWorkspace.shared.openApplication(at: app, configuration: config) { _, _ in }
    }
    #endif
}
