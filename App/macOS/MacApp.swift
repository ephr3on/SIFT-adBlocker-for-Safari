import SwiftUI
import AppKit
import SafariServices
import Security

// MARK: - Model

@MainActor
final class Model: ObservableObject {
    struct Banner: Equatable { let text: String; let isError: Bool }

    @Published var states: [String: ExtState] = [:]
    @Published var advanced: ExtState = .unknown
    @Published var busy = false
    @Published var banner: Banner?
    let stats = Stats.load()
    /// Unsigned (ad-hoc) builds need Safari's "Allow unsigned extensions", every time Safari starts.
    let isSigned = Model.teamIdentifier() != nil

    var blockerStates: [ExtState] { blockers.map { states[$0.id] ?? .unknown } }
    var blockersOn: Int { blockerStates.filter(\.isOn).count }
    var overall: Overall { .from(blockers: blockerStates, advanced: advanced) }
    var setupComplete: Bool { overall == .protected }

    func refresh() {
        Task {
            for b in blockers { states[b.id] = await BlockerControl.state(of: b.id) }
        }
        Task { advanced = await Self.advancedState() }
    }

    /// Same retry as BlockerControl.state: Safari can briefly not find a just-installed extension.
    nonisolated static func advancedState() async -> ExtState {
        var result = ExtState.unknown
        for attempt in 0..<4 {
            if attempt > 0 { try? await Task.sleep(nanoseconds: 1_500_000_000) }
            result = await withCheckedContinuation { cont in
                SFSafariExtensionManager.getStateOfSafariExtension(withIdentifier: AppInfo.advancedID) { state, error in
                    cont.resume(returning: error.map { ExtState.error($0.localizedDescription) }
                                ?? ((state?.isEnabled ?? false) ? .on : .off))
                }
            }
            if !result.isError { break }
        }
        return result
    }

    /// Asks Safari to recompile every blocker. An error here means a rule list failed to compile.
    func reloadAll() {
        guard !busy else { return }
        busy = true
        banner = Banner(text: "Safari is compiling the rules…", isError: false)
        let start = Date()
        Task {
            let errors = await BlockerControl.reloadAll(blockers)
            let secs = String(format: "%.1f", Date().timeIntervalSince(start))
            banner = errors.isEmpty
                ? Banner(text: "All \(blockers.count) blockers reloaded in \(secs) s.", isError: false)
                : Banner(text: errors.joined(separator: "\n"), isError: true)
            busy = false
            refresh()
        }
    }

    func openSafariSettings() {
        SFSafariApplication.showPreferencesForExtension(withIdentifier: AppInfo.advancedID) { _ in }
    }

    nonisolated static func teamIdentifier() -> String? {
        var code: SecStaticCode?
        guard SecStaticCodeCreateWithPath(Bundle.main.bundleURL as CFURL, [], &code) == errSecSuccess,
              let code else { return nil }
        var info: CFDictionary?
        guard SecCodeCopySigningInformation(code, SecCSFlags(rawValue: kSecCSSigningInformation), &info) == errSecSuccess,
              let dict = info as? [String: Any] else { return nil }
        return dict[kSecCodeInfoTeamIdentifier as String] as? String
    }
}

// MARK: - App

/// Started with --reload-and-quit (by the weekly auto-update, or by the Advanced extension
/// after a site was paused) the app recompiles the blockers without showing up, then quits.
let reloadAndQuit = CommandLine.arguments.contains("--reload-and-quit")

final class AppDelegate: NSObject, NSApplicationDelegate {
    func applicationWillFinishLaunching(_ notification: Notification) {
        if reloadAndQuit { _ = NSApp.setActivationPolicy(.prohibited) }
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        guard reloadAndQuit else { return }
        for window in NSApp.windows { window.orderOut(nil) }
        Task {
            let errors = await BlockerControl.reloadAll(blockers)
            if !errors.isEmpty { NSLog("Reload errors: %@", errors.joined(separator: "; ")) }
            await MainActor.run { NSApp.terminate(nil) }
        }
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { true }
}

@main
struct SiftMacApp: App {
    @NSApplicationDelegateAdaptor(AppDelegate.self) private var appDelegate
    @StateObject private var model = Model()

    var body: some Scene {
        Window(AppInfo.name, id: "main") {
            ContentView()
                .environmentObject(model)
                .frame(minWidth: 700, minHeight: 600)
        }
        .windowResizability(.contentMinSize)
        .commands {
            CommandGroup(replacing: .newItem) {}
            CommandMenu("Rules") {
                Button("Reload Rules in Safari") { model.reloadAll() }
                    .keyboardShortcut("r")
                    .disabled(model.busy)
                Button("Check Status") { model.refresh() }
                    .keyboardShortcut("r", modifiers: [.command, .shift])
                Divider()
                Button("Open Safari Extension Settings") { model.openSafariSettings() }
                    .keyboardShortcut(",", modifiers: [.command, .shift])
            }
        }
    }
}

// MARK: - Main window

struct ContentView: View {
    @EnvironmentObject var model: Model
    @Environment(\.scenePhase) private var scenePhase

    var body: some View {
        VStack(spacing: 0) {
            ScrollView {
                VStack(alignment: .leading, spacing: 22) {
                    StatusHeader()
                    if !model.setupComplete && model.overall != .checking { SetupCard() }
                    ProtectionSection()
                    if let s = model.stats { ListsSection(stats: s) }
                }
                .padding(28)
            }
            Divider()
            BottomBar()
        }
        .background(Color(nsColor: .windowBackgroundColor))
        .onAppear { model.refresh() }
        .onReceive(DistributedNotificationCenter.default().publisher(for: AppInfo.reloadNotification)) { _ in
            model.reloadAll()
        }
        .onChange(of: scenePhase) { _, phase in if phase == .active { model.refresh() } }
    }
}

// MARK: Status

struct StatusHeader: View {
    @EnvironmentObject var model: Model

    var body: some View {
        HStack(alignment: .center, spacing: 20) {
            ZStack {
                Circle().fill(tint.opacity(0.15)).frame(width: 76, height: 76)
                Image(systemName: symbol)
                    .font(.system(size: 34, weight: .semibold))
                    .foregroundStyle(tint)
                    .contentTransition(.symbolEffect(.replace))
            }
            VStack(alignment: .leading, spacing: 6) {
                Text(title).font(.system(size: 26, weight: .bold))
                Text(subtitle).font(.body).foregroundStyle(.secondary)
                if let s = model.stats {
                    HStack(spacing: 16) {
                        Metric(value: s.totalRules.formatted(), label: "rules")
                        Metric(value: "\(s.scriptlets.sites.formatted())", label: "sites with fixes")
                        Metric(value: "\(s.lists.count)", label: "filter lists")
                        Text("Updated \(s.generatedDate.formatted(.relative(presentation: .named)))")
                            .font(.callout).foregroundStyle(.secondary)
                    }
                    .padding(.top, 2)
                }
            }
            Spacer(minLength: 0)
        }
    }

    private var tint: Color {
        switch model.overall {
        case .protected: .green
        case .partial: .orange
        case .problem: .red
        case .off: .secondary
        case .checking: .accentColor
        }
    }
    private var symbol: String {
        switch model.overall {
        case .protected: "checkmark.shield.fill"
        case .partial: "shield.lefthalf.filled"
        case .problem: "exclamationmark.shield.fill"
        case .off: "shield.slash"
        case .checking: "shield"
        }
    }
    private var title: String {
        switch model.overall {
        case .protected: "You're protected"
        case .partial: "Almost set up"
        case .problem: "Something needs attention"
        case .off: "\(AppInfo.name) is off in Safari"
        case .checking: "Checking Safari…"
        }
    }
    private var subtitle: String {
        switch model.overall {
        case .protected: "All \(blockers.count + 1) parts of \(AppInfo.name) are on. Ads, trackers and annoyances are blocked in Safari."
        case .partial(let on, let of): "\(on) of \(of) parts are on. Finish the steps below to block everything."
        case .problem: "Safari couldn't load some rules. Click Reload Rules; if it keeps failing, see the error below."
        case .off: "Turn on its extensions in Safari's settings to start blocking."
        case .checking: "Asking Safari which extensions are on."
        }
    }
}

struct Metric: View {
    let value: String
    let label: String
    var body: some View {
        HStack(spacing: 4) {
            Text(value).fontWeight(.semibold).monospacedDigit()
            Text(label).foregroundStyle(.secondary)
        }
        .font(.callout)
    }
}

// MARK: Setup

struct SetupCard: View {
    @EnvironmentObject var model: Model

    var body: some View {
        Card {
            VStack(alignment: .leading, spacing: 14) {
                Text("Finish setting up").font(.headline)
                if !model.isSigned {
                    SetupStep(number: 1, done: nil,
                              title: "Allow unsigned extensions",
                              detail: "Safari → Settings → Advanced → tick “Show features for web developers”. Then Developer → tick “Allow unsigned extensions”. Safari turns this off when it quits; build with your Apple ID (TEAM=… ./build.sh) to skip this step.")
                }
                SetupStep(number: model.isSigned ? 1 : 2, done: model.blockersOn == blockers.count,
                          title: "Turn on the \(blockers.count) content blockers (\(model.blockersOn) of \(blockers.count) on)",
                          detail: "Safari → Settings → Extensions → tick every “\(AppInfo.name) – …” entry.")
                SetupStep(number: model.isSigned ? 2 : 3, done: model.advanced == .on,
                          title: "Turn on \(AppInfo.name) – Advanced and allow it everywhere",
                          detail: "Tick it, click Edit Websites… and set “Other Websites” to Allow. It removes YouTube ads, anti-adblock walls and cookie walls.")
                Button {
                    model.openSafariSettings()
                } label: {
                    Label("Open Safari Settings", systemImage: "safari")
                }
                .buttonStyle(.borderedProminent)
                .controlSize(.large)
            }
        }
    }
}

struct SetupStep: View {
    let number: Int
    /// nil: can't be checked from the app.
    let done: Bool?
    let title: String
    let detail: String

    var body: some View {
        HStack(alignment: .top, spacing: 12) {
            ZStack {
                Circle().fill(done == true ? Color.green : Color.accentColor.opacity(0.15)).frame(width: 24, height: 24)
                if done == true {
                    Image(systemName: "checkmark").font(.caption.bold()).foregroundStyle(.white)
                } else {
                    Text("\(number)").font(.caption.bold()).foregroundStyle(Color.accentColor)
                }
            }
            VStack(alignment: .leading, spacing: 3) {
                Text(title).fontWeight(.medium).strikethrough(done == true, color: .secondary)
                    .foregroundStyle(done == true ? Color.secondary : Color.primary)
                Text(detail).font(.callout).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            }
        }
    }
}

// MARK: Protection

struct ProtectionSection: View {
    @EnvironmentObject var model: Model
    private let columns = [GridItem(.adaptive(minimum: 200), spacing: 12)]

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            Text("Protection").font(.title3.bold())
            LazyVGrid(columns: columns, spacing: 12) {
                ProtectionTile(symbol: "wand.and.stars", title: "Advanced",
                               detail: "YouTube ads, anti-adblock walls, element picker",
                               footnote: model.stats.map { "\($0.cosmetic.filters.formatted()) filters" },
                               state: model.advanced)
                ForEach(blockers) { b in
                    ProtectionTile(symbol: b.symbol, title: b.title, detail: b.detail,
                                   footnote: model.stats?.rules(for: b).map { "\($0.formatted()) rules" },
                                   state: model.states[b.id] ?? .unknown)
                }
            }
        }
    }
}

struct ProtectionTile: View {
    let symbol: String
    let title: String
    let detail: String
    let footnote: String?
    let state: ExtState

    var body: some View {
        Card(padding: 14) {
            VStack(alignment: .leading, spacing: 8) {
                HStack {
                    Image(systemName: symbol)
                        .font(.system(size: 15, weight: .semibold))
                        .foregroundStyle(state.isOn ? Color.accentColor : .secondary)
                        .frame(width: 30, height: 30)
                        .background((state.isOn ? Color.accentColor : Color.secondary).opacity(0.12),
                                    in: RoundedRectangle(cornerRadius: 7))
                    Spacer()
                    StatePill(state: state)
                }
                Text(title).fontWeight(.semibold)
                Text(detail).font(.caption).foregroundStyle(.secondary)
                    .lineLimit(2, reservesSpace: true)
                if case .error(let message) = state {
                    Text(message).font(.caption2).foregroundStyle(.red).lineLimit(2).help(message)
                } else if let footnote {
                    Text(footnote).font(.caption2).foregroundStyle(.tertiary).monospacedDigit()
                }
            }
        }
    }
}

struct StatePill: View {
    let state: ExtState
    var body: some View {
        Text(label)
            .font(.caption2.weight(.semibold))
            .padding(.horizontal, 7).padding(.vertical, 2)
            .foregroundStyle(color)
            .background(color.opacity(0.14), in: Capsule())
    }
    private var label: String {
        switch state { case .on: "On"; case .off: "Off"; case .unknown: "…"; case .error: "Error" }
    }
    private var color: Color {
        switch state { case .on: .green; case .off: .secondary; case .unknown: .secondary; case .error: .red }
    }
}

// MARK: Lists

struct ListsSection: View {
    let stats: Stats
    @State private var expanded = false

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            if stats.ageInDays >= 14 {
                Label("The filter lists are \(stats.ageInDays) days old. Run ./update-lists.sh && ./build.sh, or turn on weekly updates with scripts/auto-update.sh install.",
                      systemImage: "clock.badge.exclamationmark")
                    .font(.callout)
                    .foregroundStyle(.orange)
            }
            DisclosureGroup(isExpanded: $expanded) {
                LazyVGrid(columns: [GridItem(.flexible(), alignment: .leading), GridItem(.flexible(), alignment: .leading)],
                          alignment: .leading, spacing: 6) {
                    ForEach(stats.lists) { l in
                        HStack(spacing: 6) {
                            Text(l.name).lineLimit(1)
                            Text(l.version).foregroundStyle(.tertiary).lineLimit(1)
                        }
                        .font(.caption)
                    }
                }
                .padding(.top, 6)
            } label: {
                Text("Filter lists · compiled \(stats.generatedDate.formatted(date: .abbreviated, time: .shortened))")
                    .font(.callout).foregroundStyle(.secondary)
            }
        }
    }
}

// MARK: Bottom bar

struct BottomBar: View {
    @EnvironmentObject var model: Model

    var body: some View {
        HStack(spacing: 12) {
            if let b = model.banner {
                Label(b.text, systemImage: b.isError ? "exclamationmark.triangle.fill" : "info.circle")
                    .font(.callout)
                    .foregroundStyle(b.isError ? Color.red : Color.secondary)
                    .lineLimit(3)
                    .textSelection(.enabled)
            } else {
                Text("\(AppInfo.name) \(AppInfo.version) · nothing you browse leaves your Mac")
                    .font(.callout).foregroundStyle(.tertiary)
            }
            Spacer()
            if model.busy { ProgressView().controlSize(.small) }
            Button("Safari Settings") { model.openSafariSettings() }
            Button("Reload Rules") { model.reloadAll() }
                .disabled(model.busy)
                .keyboardShortcut(.defaultAction)
                .help("Ask Safari to recompile every content blocker (⌘R)")
        }
        .padding(.horizontal, 20)
        .padding(.vertical, 12)
        .background(.bar)
    }
}

// MARK: Card

struct Card<Content: View>: View {
    var padding: CGFloat = 18
    @ViewBuilder let content: Content

    var body: some View {
        content
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(padding)
            .background(Color(nsColor: .controlBackgroundColor), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).strokeBorder(Color(nsColor: .separatorColor).opacity(0.6)))
    }
}
