<p align="center">
  <img src="docs/screenshots/icon.png" alt="" width="112">
</p>

<h1 align="center">Sift</h1>

<p align="center">
  <b>A free, open-source ad blocker for Safari on Mac, iPhone and iPad.</b>
</p>

<p align="center">
  <a href="https://github.com/ephr3on/sift/actions/workflows/ci.yml"><img src="https://github.com/ephr3on/sift/actions/workflows/ci.yml/badge.svg" alt="Tests"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-GPL--3.0-blue" alt="License: GPL-3.0"></a>
  <img src="https://img.shields.io/badge/macOS-14%2B-lightgrey" alt="macOS 14+">
  <img src="https://img.shields.io/badge/iOS-17%2B-lightgrey" alt="iOS 17+">
</p>

Sift blocks ads, trackers, cookie banners and annoyances using the same filter lists as
uBlock Origin, compiled ahead of time by Brave's [adblock-rust](https://github.com/brave/adblock-rust).
Everything runs on your device: no account, no servers, no telemetry.

<p align="center">
  <img src="docs/screenshots/mac-app.png" alt="The Sift app on macOS: protection status and the nine parts of Sift, all on" width="820">
</p>

## Features

- **Ads, trackers, malware, cookie banners and annoyances**: about 430,000 rules from more than 20 lists,
  run by Safari's own content-blocking engine, so blocking costs no CPU or battery.
- **YouTube ads and anti-adblock walls**: uBlock Origin's scriptlets run on the 32,000+ sites
  that need them.
- **Advanced filters**: uBlock's procedural cosmetic filters (`:has-text`, `:upward`, `:xpath`,
  `:remove()`…) and network rules for `$redirect`, `$removeparam` and `$csp`.
- **Remove anything yourself**: pick an element on a page to hide it for good, unlock pages
  that block scrolling, or remove ad-blocker walls automatically on a site.
- **Pause per site** from the toolbar.
- **Weekly automatic updates** (Mac), tested before they're installed.
- **Mac, iPhone and iPad** from the same code and lists.

## Install on a Mac

You need:

- macOS 14 or later with Safari 17 or later
- [Xcode](https://apps.apple.com/app/xcode/id497799835) (free). Open it once to accept the license.
- [Rust](https://rustup.rs), to compile the filter lists: `curl https://sh.rustup.rs -sSf | sh`

Then:

```bash
git clone https://github.com/ephr3on/sift.git
cd sift
./build.sh
```

The first build downloads and compiles the filter lists (a few minutes), builds the app and
installs it to `~/Applications/Sift.app`. Then open **Sift** and follow its setup checklist:

1. **Safari → Settings → Extensions:** tick every **Sift** entry.
2. Select **Sift – Advanced** → **Edit Websites…** → set *Other Websites* to **Allow**.
3. Quit and reopen Safari.

### Skip "Allow unsigned extensions" (recommended)

A plain `./build.sh` makes an unsigned build, which Safari only runs while **Settings → Developer →
Allow unsigned extensions** is ticked, and Safari unticks it every time it quits. Signing with your
Apple ID avoids that; a free Apple ID works:

1. In Xcode, open **Settings → Accounts** and add your Apple ID.
2. Select your team → **Manage Certificates…** → **+** → **Apple Development**.
3. Find your Team ID: `security find-certificate -c "Apple Development" -p | openssl x509 -noout -subject`
   shows it as `OU=`.
4. Build once with it; it's remembered in `local.conf`:

```bash
TEAM=ABCDE12345 ./build.sh
```

## Install on iPhone and iPad

Install the iOS platform in **Xcode → Settings → Components**, connect the device by cable, tap
**Trust**, and turn on **Settings → Privacy & Security → Developer Mode** on it. Then:

```bash
./ios.sh            # build, sign with your team and install on the connected iPhone/iPad
./ios.sh --sim      # or install on the iOS Simulator
```

Or open `Sift.xcodeproj` in Xcode, pick the **Sift iOS** scheme and your device, and press Run.

On the device: **Settings → Apps → Safari → Extensions**, turn on every **Sift** entry, open
**Sift – Advanced** and set **All Websites → Allow**.

With a free Apple ID, iOS stops opening self-installed apps after 7 days; run `./ios.sh` again to
renew. On iPhone, pausing a site from the toolbar pauses the extension; for the content blockers
also use Safari's **aA → Turn Off Content Blockers**.

## Using it

<img src="docs/screenshots/safari-popup.png" alt="Sift's popup in Safari's toolbar" width="300" align="right">

Click the Sift shield in Safari's toolbar (on iPhone: the extensions button or **aA**):

- **Blocking on this site**: switch off to pause Sift on the current site.
- **Pick element to remove**: point at an ad or a wall, click it, then *Remove* (or *Remove &
  unlock page*). It's remembered for that site. ↑/↓ widen or narrow the selection.
- **Unlock page now**: removes an ad-blocker wall or overlay and restores scrolling.
- **Always remove walls on this site**: does that automatically on every visit.
- **Copy all my rules**: your rules in uBlock format, for `my-filters.txt` or a backup.

The Sift app shows whether every part is switched on in Safari, walks you through the setup if
not, and reloads the rules after an update.

<br clear="right">

## Keeping the lists up to date

Automatically, once a week (needs Rust and a signed build):

```bash
scripts/auto-update.sh install     # Sundays 11:23, or at the next wake-up
scripts/auto-update.sh status
scripts/auto-update.sh run         # update now
scripts/auto-update.sh uninstall
```

Each update runs the full test suite first; if anything fails, it keeps the current rules and
notifies you. macOS doesn't let background jobs read `~/Downloads`, `~/Desktop` or `~/Documents`,
so `install` offers to move the project to `~/Developer/Sift`.

By hand: `./update-lists.sh && ./build.sh`. For iPhone/iPad, run `./ios.sh` afterwards.

## Customising

- **Lists**: edit `lists.conf`. Keep each blocker under Safari's 150,000-rule limit;
  `./update-lists.sh` prints the counts. `extra-filters/strict.txt` (off by default) also blocks
  consent managers, A/B testing and social SDKs, at some risk of breaking sites.
- **Your own filters**: `my-filters.txt`, in uBlock Origin / AdBlock Plus syntax, including
  `##+js(...)` scriptlets. They go into the *Custom* blocker.
- **Name, version, bundle IDs**: `project.conf`. Your signing team and bundle ID prefix are kept
  in `local.conf`, which isn't committed.

## Privacy

Sift has no servers and sends nothing anywhere. The content blockers are rule lists that Safari
applies itself; the extension runs only on your device and stores your settings in Safari's
extension storage. The only network access is downloading the filter lists from their public
sources when you build or update.

## Limits

These come from Safari's extension model:

- Filters with no Safari equivalent are skipped: `$redirect-rule` for servers that aren't
  blocked everywhere, regex `$removeparam`, `method=`, `header=`, HTML filtering and `$replace`.
  uBlock's lists have scriptlet alternatives for many of these, and those are included.
- Advanced cosmetic filters start a moment after the page does, so an element may flash before
  it's hidden.
- No blocker is undetectable: a page can notice that an ad didn't arrive. When a site still
  complains, pause it or report it (see below).
- Ads in other iPhone apps aren't affected: Safari extensions only work in Safari.

## Troubleshooting

- **Safari lists the extensions twice, or they don't work**: quit Safari and run `scripts/doctor.sh`.
- **The app shows "Error" for a blocker**: click **Reload Rules**. If it persists, the error text
  says why; please open an issue with it.
- **A site is broken**: pause Sift on it from the toolbar to confirm, then
  [report it](https://github.com/ephr3on/sift/issues/new?template=broken-site.yml). If the problem
  is in a filter list, it's best reported to the list (uBlock Origin's
  [uAssets](https://github.com/uBlockOrigin/uAssets/issues) or [EasyList](https://github.com/easylist/easylist)).

## Development

```bash
scripts/test-all.sh               # everything: unit tests, rebuild, real-WebKit checks, app compiles, JS tests
scripts/test-all.sh --no-rebuild  # test what's built now
scripts/test-all.sh --offline     # skip the parts that need the network
```

The WebKit checks compile every content blocker, load uBlock Origin Lite's test page with all
rules and scripts, and make sure YouTube, Google, Wikipedia, GitHub, Amazon, Reddit and others
don't come up blank. GitHub Actions runs the same suite on every push.

See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for how it works, and
[CONTRIBUTING.md](CONTRIBUTING.md) for how to help.

## License and credits

Sift is free software under the [GNU General Public License v3.0](LICENSE). It builds on
[brave/adblock-rust](https://github.com/brave/adblock-rust) (MPL-2.0) and uBlock Origin's
scriptlets (GPL-3.0), and uses filter lists maintained by uBlock Origin, EasyList, HaGeZi and
others; see [NOTICE.md](NOTICE.md) for each list and its license.

Sift is an independent project, not affiliated with Apple, uBlock Origin, Brave or EasyList.
Safari is a trademark of Apple Inc.
