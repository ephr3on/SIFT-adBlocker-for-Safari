# Changelog

## 2.2.0 — 2026-11-19

First public release as **Sift**.

- New name, and one place to change it (`project.conf`).
- Redesigned Mac and iPhone/iPad apps: protection status at a glance, a setup checklist that
  ticks itself off, and a card for each kind of protection.
- iPhone and iPad version (`./ios.sh`).
- Element picker, "Unlock page now" and "Always remove walls on this site".
- Network rules for uBlock's `$redirect`, `$redirect-rule`, `$removeparam` and `$csp`.
- uBlock Origin's own scriptlets, built from its latest release.
- Weekly automatic updates that run the test suite before installing.
- `scripts/test-all.sh`: one command for the unit tests, real-WebKit checks (uBlock Origin Lite's
  test page, blank-page checks on popular sites) and app compiles. Also runs on GitHub Actions.
- Filter lists are compiled on first build instead of being stored in the repository.
- Signing team and bundle ID prefix are kept in `local.conf`, outside the shared project.

### Fixes since the first private builds

- Content blockers no longer get killed by Safari at load (AppKit wasn't linked).
- YouTube and Google no longer show blank pages (bogus "hide everywhere except" rules).
- Site-specific hiding rules now apply on `www.` and other subdomains.
- `site>>` rules apply only inside frames, as in uBlock Origin.
- Building no longer deletes the freshly built app (`/tmp` vs `/private/tmp`).
- Pausing a site now also pauses the content blockers on macOS (the extension couldn't find them
  from inside its sandbox).
- The popup no longer claims the extension lacks website access when Safari has granted it.
- The app retries briefly when Safari can't find a just-installed extension, instead of showing
  an error.
