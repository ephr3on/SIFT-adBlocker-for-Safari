import SwiftUI
import UIKit
import SafariServices

// iPhone / iPad app. The content blockers and the Advanced extension are the same code and
// lists as on the Mac; this app shows their state, reloads them and explains how to switch them
// on (iOS has no API to open Safari's extension settings directly, or to read the Advanced
// extension's state).

@MainActor
final class Model: ObservableObject {
    @Published var states: [String: ExtState] = [:]
    @Published var busy = false
    @Published var message: (text: String, isError: Bool)?
    let stats = Stats.load()

    var blockerStates: [ExtState] { blockers.map { states[$0.id] ?? .unknown } }
    var onCount: Int { blockerStates.filter(\.isOn).count }
    var overall: Overall { .from(blockers: blockerStates, advanced: nil) }

    func refresh() {
        Task { for b in blockers { states[b.id] = await BlockerControl.state(of: b.id) } }
    }

    func reloadAll() {
        guard !busy else { return }
        busy = true
        message = nil
        Task {
            let errors = await BlockerControl.reloadAll(blockers.filter { states[$0.id] == .on })
            busy = false
            message = errors.isEmpty
                ? (text: "Rules reloaded.", isError: false)
                : (text: errors.joined(separator: "\n"), isError: true)
            refresh()
        }
    }
}

@main
struct SiftIOSApp: App {
    @StateObject private var model = Model()
    @Environment(\.scenePhase) private var phase

    var body: some Scene {
        WindowGroup {
            ContentView()
                .environmentObject(model)
                .onChange(of: phase) { _, p in if p == .active { model.refresh() } }
        }
    }
}

struct ContentView: View {
    @EnvironmentObject var model: Model
    @State private var showLists = false

    var body: some View {
        NavigationStack {
            List {
                Section { StatusHeader() }
                    .listRowBackground(Color.clear)
                    .listRowInsets(EdgeInsets(top: 8, leading: 4, bottom: 4, trailing: 4))

                if model.overall != .protected && model.overall != .checking {
                    Section {
                        SetupStep(number: 1, done: nil, title: "Open the Settings app",
                                  detail: "Go to Apps → Safari → Extensions.")
                        SetupStep(number: 2, done: model.onCount == blockers.count,
                                  title: "Turn on the content blockers",
                                  detail: "Switch on every “\(AppInfo.name) – …” entry (\(model.onCount) of \(blockers.count) on).")
                        SetupStep(number: 3, done: nil, title: "Turn on \(AppInfo.name) – Advanced",
                                  detail: "Open it, switch it on and set All Websites to Allow. It removes YouTube ads, anti-adblock walls and cookie walls.")
                    } header: {
                        Text("Finish setting up")
                    }
                }

                Section {
                    ForEach(blockers) { b in
                        BlockerRow(blocker: b, state: model.states[b.id] ?? .unknown,
                                   rules: model.stats?.rules(for: b))
                    }
                    Button {
                        model.reloadAll()
                    } label: {
                        HStack {
                            Label("Reload rules", systemImage: "arrow.clockwise")
                            Spacer()
                            if model.busy { ProgressView() }
                        }
                    }
                    .disabled(model.busy || model.onCount == 0)
                } header: {
                    Text("Protection")
                } footer: {
                    if let m = model.message {
                        Text(m.text).foregroundStyle(m.isError ? Color.red : Color.secondary)
                    }
                }

                Section {
                    Tip(symbol: "hand.raised", title: "Pause a site",
                        text: "In Safari tap the extensions button (or aA) → \(AppInfo.name) – Advanced → switch off blocking. For the content blockers, also tap aA → Turn Off Content Blockers.")
                    Tip(symbol: "cursorarrow.rays", title: "Remove something yourself",
                        text: "Same menu → Pick element to remove, then tap the box you want gone. \(AppInfo.name) remembers it for that site.")
                    Tip(symbol: "lock.open", title: "Page won't scroll?",
                        text: "Same menu → Unlock page now removes ad-blocker walls and restores scrolling.")
                } header: {
                    Text("In Safari")
                }

                if let s = model.stats {
                    Section {
                        DisclosureGroup(isExpanded: $showLists) {
                            ForEach(s.lists) { l in
                                LabeledContent(l.name, value: l.version).font(.footnote)
                            }
                        } label: {
                            LabeledContent("Filter lists", value: "\(s.lists.count)")
                        }
                        LabeledContent("Rules compiled", value: s.generatedDate.formatted(date: .abbreviated, time: .omitted))
                    } header: {
                        Text("About")
                    } footer: {
                        Text("\(AppInfo.name) \(AppInfo.version). Everything runs on this device; nothing you browse is sent anywhere. Apps installed with a free Apple developer account stop opening after 7 days: install again from your Mac to renew.")
                    }
                }
            }
            .listStyle(.insetGrouped)
            .navigationTitle(AppInfo.name)
            .refreshable { model.refresh() }
            .onAppear { model.refresh() }
        }
    }
}

struct StatusHeader: View {
    @EnvironmentObject var model: Model

    var body: some View {
        HStack(spacing: 16) {
            Image(systemName: symbol)
                .font(.system(size: 30, weight: .semibold))
                .foregroundStyle(tint)
                .frame(width: 64, height: 64)
                .background(tint.opacity(0.15), in: Circle())
            VStack(alignment: .leading, spacing: 4) {
                Text(title).font(.title2.bold())
                Text(subtitle).font(.subheadline).foregroundStyle(.secondary)
                if let s = model.stats {
                    Text("\(s.totalRules.formatted()) rules · updated \(s.generatedDate.formatted(.relative(presentation: .named)))")
                        .font(.caption).foregroundStyle(.secondary)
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
        case .problem: "Needs attention"
        case .off: "Not on yet"
        case .checking: "Checking…"
        }
    }
    private var subtitle: String {
        switch model.overall {
        case .protected: "All content blockers are on in Safari."
        case .partial(let on, let of): "\(on) of \(of) content blockers are on."
        case .problem: "Safari couldn't load some rules. Tap Reload rules."
        case .off: "Switch on \(AppInfo.name) in Safari's settings."
        case .checking: "Asking Safari…"
        }
    }
}

struct BlockerRow: View {
    let blocker: Blocker
    let state: ExtState
    let rules: Int?

    var body: some View {
        HStack(spacing: 12) {
            Image(systemName: blocker.symbol)
                .font(.system(size: 15, weight: .semibold))
                .foregroundStyle(.white)
                .frame(width: 30, height: 30)
                .background(state.isOn ? Color.accentColor : Color.gray, in: RoundedRectangle(cornerRadius: 7, style: .continuous))
            VStack(alignment: .leading, spacing: 2) {
                Text(blocker.title)
                Group {
                    if case .error(let e) = state {
                        Text(e).foregroundStyle(.red)
                    } else {
                        Text(rules.map { "\(blocker.detail) · \($0.formatted()) rules" } ?? blocker.detail)
                    }
                }
                .font(.caption).foregroundStyle(.secondary).lineLimit(2)
            }
            Spacer(minLength: 8)
            switch state {
            case .on: Text("On").font(.subheadline.weight(.medium)).foregroundStyle(.green)
            case .off: Text("Off").font(.subheadline).foregroundStyle(.secondary)
            case .unknown: ProgressView()
            case .error: Image(systemName: "exclamationmark.triangle.fill").foregroundStyle(.orange)
            }
        }
        .padding(.vertical, 2)
    }
}

struct SetupStep: View {
    let number: Int
    let done: Bool?
    let title: String
    let detail: String

    var body: some View {
        HStack(alignment: .top, spacing: 12) {
            ZStack {
                Circle().fill(done == true ? Color.green : Color.accentColor.opacity(0.15)).frame(width: 26, height: 26)
                if done == true {
                    Image(systemName: "checkmark").font(.caption.bold()).foregroundStyle(.white)
                } else {
                    Text("\(number)").font(.caption.bold()).foregroundStyle(Color.accentColor)
                }
            }
            VStack(alignment: .leading, spacing: 2) {
                Text(title).font(.subheadline.weight(.semibold))
                Text(detail).font(.footnote).foregroundStyle(.secondary)
            }
        }
        .padding(.vertical, 2)
    }
}

struct Tip: View {
    let symbol: String
    let title: String
    let text: String

    var body: some View {
        HStack(alignment: .top, spacing: 12) {
            Image(systemName: symbol).foregroundStyle(Color.accentColor).frame(width: 24)
            VStack(alignment: .leading, spacing: 2) {
                Text(title).font(.subheadline.weight(.semibold))
                Text(text).font(.footnote).foregroundStyle(.secondary)
            }
        }
        .padding(.vertical, 2)
    }
}
