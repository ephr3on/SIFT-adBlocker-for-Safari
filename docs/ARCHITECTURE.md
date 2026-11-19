# Architecture

How Sift turns filter lists into something Safari can run. For using and building the app,
see the [README](../README.md).

## The parts

| Part | Where | What it does |
|---|---|---|
| 8 content blockers | `Blockers/` | Safari compiles each `blockerList.json` (max 150,000 rules) and applies it natively: network blocking and CSS element hiding. `ContentBlockerRequestHandler.swift` hands the list to Safari and adds a rule that turns the blocker off on paused sites (macOS). |
| Advanced web extension | `WebExtension/` | MV3 extension: uBlock Origin scriptlets, procedural cosmetic filters, declarativeNetRequest rule sets for `$redirect`/`$removeparam`/`$csp`, the element picker and the wall remover. `SafariWebExtensionHandler.swift` stores paused sites for the content blockers. |
| Apps | `App/` | `macOS/MacApp.swift` and `iOS/IOSApp.swift` show status and ask Safari to reload the blockers; `Shared.swift` is common to both. |
| Compiler | `converter/` | `abcompile`, built on [brave/adblock-rust](https://github.com/brave/adblock-rust), turns the lists in `lists.conf` into all of the generated files. |
| Build and project files | `scripts/`, `project.conf` | `generate-xcodeproj.py` writes the Xcode project, the xcconfig files, the entitlements and the manifest's name and version from `project.conf` and your `local.conf`. |

Generated files are not committed: `Blockers/*/blockerList.json`, `WebExtension/Resources/generated/`
and `App/stats.json` come from `./update-lists.sh`.

## How the rules are compiled

`abcompile` uses adblock-rust to parse every list, then produces four outputs:

1. **Content blocker rules.** For each blocker, adblock-rust's `content-blocking` converter (the same one Brave uses for Brave on iOS) writes `Blockers/<Name>/blockerList.json`.
2. **Scriptlet bundles.** For each scriptlet, one file (`generated/sl-*.js`) holds uBlock Origin's implementation plus a hostname → arguments table. The extension registers it in the page context (`world: MAIN`, `document_start`), and only for those hostnames.
   - Rules written for any domain ending (`site.*`) work differently. A ~35 KB gate checks each page and injects the matching bundle immediately. It also registers that bundle for the site, so later visits get it before any page script runs.
3. **Advanced cosmetic filters.** These are split by hostname into 8 shards and applied by `cosmetic.js`, which uses a MutationObserver to catch content added later. adblock-rust (with `css-validation`) splits most of them into operators; selectors it can't split, such as advanced syntax nested in `:has()`/`:not()`, are parsed by the engine itself.
   - Safari-specific conversions (`converter/src/safari.rs`):
     - `to=` path filters are rewritten into a form Safari's converter accepts.
     - Regex network filters that fit WebKit's regex subset are converted directly.
     - Advanced selectors are kept out of the content blockers, where Safari would discard them.
4. **Network rules the content blockers can't express** (`$redirect=`, `$removeparam=`, `$csp=` and their exceptions) become declarativeNetRequest rule sets of the Advanced extension (`generated/dnr-*.json`, `converter/src/dnr.rs`). Redirect targets (noop scripts, 1×1 images, …) come from the resource library. Each kind is its own rule set, so Safari can reject one without the others. `$csp` filters are also applied by `csp.js` as a `<meta>` policy at document start, because Safari may not let extensions change response headers. For page loads, `domain=` is matched against the page itself, as in uBlock.
5. **`registry.json` and `stats.json`.** These record what the extension registers and the numbers the app shows.



## Staying hidden from ad-block detectors

- The **Adblock Warning Removal List** (EasyList's anti-adblock list) and uBlock's own anti-adblock scriptlets remove detector walls on known sites.
- uBlock's `$redirect-rule` stand-ins (fake AdSense, Google IMA, GPT, Analytics…) are served for ad servers that are blocked anyway, so pages see an ad library that "loaded" instead of a failed request. Where uBlock's lists let the real file through on a site, so does Safari.
- The extension leaves no recognisable traces in pages: hiding CSS goes in through Safari (`scripting.insertCSS`), outside the page's DOM; hidden elements carry a random attribute; scriptlets share one random, unbranded marker.
- No blocker is undetectable: a page can always notice that an ad didn't arrive or a bait element was hidden. When a site still complains, pause it from the toolbar, or report it to uBlock's filter list team; fixes reach you with the weekly update.


## Pausing a site

On macOS the popup's switch pauses everything on a site: the extension's scripts and network
rules (a dynamic `allowAllRequests` rule) and, through native messaging, the content blockers,
which read `~/Library/Application Support/Sift/paused-sites.json` and append an
`ignore-previous-rules` rule for those sites. The sandboxed extensions may read (blockers) or write
(Advanced) only that folder. iOS gives extensions no shared folder without an App Group, so there
the content blockers are paused with Safari's own *aA → Turn Off Content Blockers*.
