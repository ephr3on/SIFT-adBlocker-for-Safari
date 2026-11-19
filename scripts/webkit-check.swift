// Real-WebKit checks for the Safari blocker (run by scripts/test-all.sh; macOS only):
//   1. every Blockers/*/blockerList.json compiles with WebKit's content-rule compiler (the one
//      Safari uses) and stays under Safari's 150,000-rule limit;
//   2. the extension's declarativeNetRequest rule sets are well-formed;
//   3. the uBO Lite test page, loaded in a WebKit view with all blockers and the Advanced
//      extension's scripts injected the way Safari injects them, gives the expected results;
//   4. real sites still show their content (no blank pages like the old YouTube bug).
// Usage: xcrun swift scripts/webkit-check.swift <project-dir> [--offline]
// Prints PASS/FAIL lines; exit code 1 if anything failed.

import AppKit
import Foundation
import WebKit

let args = CommandLine.arguments
let project = URL(fileURLWithPath: args.count > 1 ? args[1] : FileManager.default.currentDirectoryPath)
let offline = args.contains("--offline")
let resources = project.appendingPathComponent("WebExtension/Resources")
var failures = 0
var windows: [NSWindow] = []   // keep the offscreen windows alive while pages load

func pass(_ s: String) { print("  PASS  \(s)") }
func fail(_ s: String) { print("  FAIL  \(s)"); failures += 1 }
func note(_ s: String) { print("  ----  \(s)") }

// MARK: - helpers

func readJSON(_ url: URL) -> Any? {
    guard let d = try? Data(contentsOf: url) else { return nil }
    return try? JSONSerialization.jsonObject(with: d)
}

@MainActor
func compile(_ store: WKContentRuleListStore, id: String, json: String) async -> (WKContentRuleList?, String?) {
    await withCheckedContinuation { cont in
        store.compileContentRuleList(forIdentifier: id, encodedContentRuleList: json) { list, error in
            cont.resume(returning: (list, error.map { "\($0)" }))
        }
    }
}

/// Match pattern check for the patterns the converter writes (*://*/*, *://*.host/*, <all_urls>).
func matches(_ pattern: String, _ url: URL) -> Bool {
    if pattern == "<all_urls>" || pattern == "*://*/*" { return url.scheme == "http" || url.scheme == "https" }
    guard let r = pattern.range(of: "://") else { return false }
    var rest = String(pattern[r.upperBound...])
    guard let slash = rest.firstIndex(of: "/") else { return false }
    let hostPat = String(rest[..<slash])
    rest = String(rest[slash...])
    let host = url.host ?? ""
    if hostPat.hasPrefix("*.") {
        let base = String(hostPat.dropFirst(2))
        if host != base && !host.hasSuffix("." + base) { return false }
    } else if hostPat != "*" && hostPat != host {
        return false
    }
    if rest == "/*" { return true }
    return url.path.hasPrefix(rest.replacingOccurrences(of: "*", with: ""))
}

final class Loader: NSObject, WKNavigationDelegate {
    var done: CheckedContinuation<Bool, Never>?
    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) { done?.resume(returning: true); done = nil }
    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) { done?.resume(returning: false); done = nil }
    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) { done?.resume(returning: false); done = nil }
}

@MainActor
func load(_ web: WKWebView, _ loader: Loader, _ url: URL, timeout: TimeInterval = 30) async -> Bool {
    await withCheckedContinuation { cont in
        loader.done = cont
        web.load(URLRequest(url: url))
        DispatchQueue.main.asyncAfter(deadline: .now() + timeout) {
            if let c = loader.done { loader.done = nil; c.resume(returning: false) }
        }
    }
}

@MainActor
func eval(_ web: WKWebView, _ js: String) async -> String {
    await withCheckedContinuation { cont in
        web.evaluateJavaScript(js) { result, error in
            cont.resume(returning: (result as? String) ?? (error.map { "error: \($0.localizedDescription)" } ?? ""))
        }
    }
}

func pause(_ s: Double) async { try? await Task.sleep(nanoseconds: UInt64(s * 1_000_000_000)) }

// MARK: - checks

@MainActor
func run() async {
    let storeDir = FileManager.default.temporaryDirectory.appendingPathComponent("abs-webkit-check-\(getpid())")
    try? FileManager.default.createDirectory(at: storeDir, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: storeDir) }
    guard let store = WKContentRuleListStore(url: storeDir) else { fail("cannot create a WebKit rule store"); return }

    print("Content blockers (WebKit compiler)")
    var lists: [WKContentRuleList] = []
    let blockersDir = project.appendingPathComponent("Blockers")
    let names = ((try? FileManager.default.contentsOfDirectory(atPath: blockersDir.path)) ?? []).sorted()
    for name in names {
        let file = blockersDir.appendingPathComponent(name).appendingPathComponent("blockerList.json")
        guard let json = try? String(contentsOf: file, encoding: .utf8) else { continue }
        let count = (readJSON(file) as? [Any])?.count ?? -1
        if count < 0 { fail("\(name): not a JSON array"); continue }
        if count > 150_000 { fail("\(name): \(count) rules, over Safari's 150,000 limit"); continue }
        let start = Date()
        let (list, err) = await compile(store, id: name, json: json)
        if let list {
            lists.append(list)
            pass(String(format: "%@: %d rules compiled in %.1fs", name, count, Date().timeIntervalSince(start)))
        } else {
            fail("\(name): \(err ?? "compile error")")
        }
    }

    print("Network rule sets (declarativeNetRequest)")
    let manifest = readJSON(resources.appendingPathComponent("manifest.json")) as? [String: Any]
    let ruleResources = ((manifest?["declarative_net_request"] as? [String: Any])?["rule_resources"] as? [[String: Any]]) ?? []
    let validTypes: Set<String> = ["main_frame", "sub_frame", "stylesheet", "script", "image", "font", "object", "xmlhttprequest", "ping", "csp_report", "media", "websocket", "webtransport", "webbundle", "other"]
    for rs in ruleResources {
        let path = rs["path"] as? String ?? ""
        guard let rules = readJSON(resources.appendingPathComponent(path)) as? [[String: Any]] else { fail("\(path): unreadable"); continue }
        var problems: [String] = []
        var ids = Set<Int>()
        for r in rules {
            let id = r["id"] as? Int ?? 0
            if id < 1 || !ids.insert(id).inserted { problems.append("bad/duplicate id \(id)") }
            let c = r["condition"] as? [String: Any] ?? [:]
            for t in (c["resourceTypes"] as? [String] ?? []) where !validTypes.contains(t) { problems.append("type \(t)") }
            if let a = r["action"] as? [String: Any], let red = a["redirect"] as? [String: Any], let p = red["extensionPath"] as? String,
               !FileManager.default.fileExists(atPath: resources.appendingPathComponent(String(p.dropFirst())).path) {
                problems.append("missing \(p)")
            }
        }
        if problems.isEmpty { pass("\(path): \(rules.count) rules") } else { fail("\(path): \(problems.prefix(3).joined(separator: ", "))") }
    }

    // A WebKit view with all blockers + the extension's content scripts for the given URL.
    let registry = (readJSON(resources.appendingPathComponent("generated/registry.json")) as? [String: Any])?["scripts"] as? [[String: Any]] ?? []
    let isolated = WKContentWorld.world(name: "AdvancedExtension")
    func makeView(for url: URL) -> (WKWebView, Loader) {
        let config = WKWebViewConfiguration()
        let ucc = config.userContentController
        for l in lists { ucc.add(l) }
        for s in registry {
            let pats = s["matches"] as? [String] ?? []
            guard pats.contains(where: { matches($0, url) }) else { continue }
            let files = s["js"] as? [String] ?? []
            let source = files.compactMap { try? String(contentsOf: resources.appendingPathComponent($0), encoding: .utf8) }.joined(separator: "\n;\n")
            let world: WKContentWorld = (s["world"] as? String) == "MAIN" ? .page : isolated
            let allFrames = s["allFrames"] as? Bool ?? false
            ucc.addUserScript(WKUserScript(source: source, injectionTime: .atDocumentStart, forMainFrameOnly: !allFrames, in: world))
        }
        let web = WKWebView(frame: NSRect(x: 0, y: 0, width: 1280, height: 900), configuration: config)
        let window = NSWindow(contentRect: NSRect(x: -3000, y: -3000, width: 1280, height: 900), styleMask: [.borderless], backing: .buffered, defer: false)
        window.contentView = web
        window.orderBack(nil)
        windows.append(window)
        let loader = Loader()
        web.navigationDelegate = loader
        return (web, loader)
    }

    if offline { note("--offline: skipping the uBO test page and real sites"); return }

    print("uBO Lite test page (blockers + extension scripts in WebKit)")
    let testURL = URL(string: "https://ublockorigin.github.io/uBOL-home/tests/test-filters.html")!
    let (web, loader) = makeView(for: testURL)
    if await load(web, loader, testURL) {
        await pause(5)
        let js = """
        JSON.stringify([...document.querySelectorAll('.tile')].map(t => {
            const fp = t.querySelector('.fail-pseudo');
            let hidden;
            if (fp) {
                const b = getComputedStyle(fp, '::before');
                hidden = b.visibility === 'hidden' || b.display === 'none' || b.content === 'none';
            } else {
                const f = t.querySelector('.fail');
                hidden = !f || f.getClientRects().length === 0 || getComputedStyle(f).visibility === 'hidden';
            }
            return [t.id, hidden, t.classList.contains('exception')];
        }))
        """
        let raw = await eval(web, js)
        let rows = (try? JSONSerialization.jsonObject(with: Data(raw.utf8))) as? [[Any]] ?? []
        if rows.isEmpty { fail("could not read the test page (\(raw.prefix(80)))") }
        // Needs Safari's declarativeNetRequest (not available in a plain WebKit view), or Firefox.
        let notTestable: Set<String> = ["anf1", "anf3", "ffubo1", "ffubo2"]
        var bad: [String] = []
        var ok = 0
        for r in rows {
            guard r.count == 3, let id = r[0] as? String, let hidden = r[1] as? Bool, let exc = r[2] as? Bool else { continue }
            if notTestable.contains(id) { continue }
            if exc == !hidden { ok += 1 } else { bad.append(id) }
        }
        if bad.isEmpty { pass("\(ok) rows as expected (anf1/anf3 need Safari itself; Firefox-only rows skipped)") }
        else { fail("rows not as expected: \(bad.joined(separator: ", ")) (\(ok) others fine)") }
    } else {
        fail("test page didn't load (offline? use --offline)")
    }

    print("Real sites still show content")
    let sites = ["https://www.youtube.com/", "https://www.google.com/search?q=weather", "https://en.wikipedia.org/wiki/Safari",
                 "https://github.com/", "https://www.spiegel.de/", "https://www.amazon.de/", "https://www.reddit.com/", "https://www.bbc.com/news"]
    for s in sites {
        let url = URL(string: s)!
        let (web, loader) = makeView(for: url)
        let loaded = await load(web, loader, url, timeout: 40)
        let js = """
        (() => {
            const h = document.documentElement, b = document.body;
            const shown = el => el && el.getClientRects().length > 0 && getComputedStyle(el).visibility !== 'hidden' && getComputedStyle(el).display !== 'none';
            const text = b ? b.innerText.trim() : '';
            return JSON.stringify({ html: shown(h), body: shown(b), text: text.length,
                                    excerpt: text.slice(0, 120).replace(/\\s+/g, ' '), url: location.href });
        })()
        """
        // Consent pages (EU) and redirects take a moment: uBlock's cookie filters click through
        // them, so wait up to ~20 s for real content before judging.
        var html = false, body = false, text = 0, excerpt = "", finalURL = s
        for _ in 0..<10 {
            await pause(2)
            let raw = await eval(web, js)
            let r = (try? JSONSerialization.jsonObject(with: Data(raw.utf8))) as? [String: Any] ?? [:]
            html = r["html"] as? Bool ?? false
            body = r["body"] as? Bool ?? false
            text = r["text"] as? Int ?? 0
            excerpt = r["excerpt"] as? String ?? ""
            finalURL = r["url"] as? String ?? s
            if html && body && text >= 200 { break }
        }
        let host = url.host ?? s
        let seen = "page \(finalURL.prefix(80)), text: \"\(excerpt)\""
        if !loaded && text == 0 { note("\(host): didn't load (network?), not counted"); continue }
        if html && body && text >= 200 { pass("\(host): visible, \(text) characters of text") }
        else if html && body && ProcessInfo.processInfo.environment["CI"] != nil {
            // Cloud runners often get a bot check instead of the real page.
            note("\(host): visible but only \(text) characters (bot check on CI?), not counted; \(seen)")
        }
        else { fail("\(host): looks blank (html shown: \(html), body shown: \(body), \(text) characters; \(seen))") }
    }
}

let app = NSApplication.shared
app.setActivationPolicy(.prohibited)
Task { @MainActor in
    await run()
    print(failures == 0 ? "WebKit checks: all passed" : "WebKit checks: \(failures) failed")
    exit(failures == 0 ? 0 : 1)
}
app.run()
