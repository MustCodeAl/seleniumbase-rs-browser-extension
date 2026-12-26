# Changelog

All notable changes are listed here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [Unreleased]

## [0.1.3] - 2026-12-26

### Added

- **External IDE, Editor & Raycast Integrations (`integrations/`)**: Moved the Antigravity (`integrations/antigravity/`), JetBrains / RustRover (`integrations/jetbrains/`), Neovim (`integrations/neovim/` with `lua/sbrs.lua` and `mcphub-servers.json`), VS Code (`integrations/vscode/`), Zed (`integrations/zed/`), and Raycast TypeScript extension (`integrations/raycast/`) from core `seleniumbase-rs` into `seleniumbase-rs-companion` so companion editor and launcher tooling ships alongside the browser extensions.

### Changed

- **Sync documentation and `context7.json`**: Updated `README.md`, `package.json`, `mise.toml`, and `context7.json` to document `integrations/` alongside the Manifest V3 browser extension, Bridge, and Converter features.

## [0.1.2] - 2026-12-24

### Added

- **Live Bridge (`src/bridge/`)**: Added HTTP JSON, WebSocket, and optional Chrome `nativeMessaging` bridge with loopback-first URL validation (`src/shared/bridge.ts`), persistent `chrome.storage.local` config, `bridge/*` background handlers (`bridge/status`, `bridge/config`, `bridge/connect`, `bridge/disconnect`, `bridge/ping`, `bridge/send-steps`), and the **Bridge** panel tab.
- **In-Browser Script Converter (`src/converter/`, `src/shared/converter/`)**: Added format auto-detection and parsers for Selenium IDE (`.side`), Playwright (JS/TS), Puppeteer / Chrome DevTools Recorder JSON, and Python SeleniumBase (`BaseCase` and `sb.cdp`), extended `StepType` and `codegen/` with assertions, waits, sleeps, screenshots, and script evaluation, added `converter/convert`, and enabled the **Convert** panel tab.

### Changed

- **Sync with `seleniumbase-rs` `v0.18.0` and `seleniumbase-rs-stealth` `v0.18.0` (`package.json`, `e2e/Cargo.toml`, `e2e/src/scratch.rs`, `e2e/README.md`, `README.md`, `context7.json`)**: Bumped companion extension version to `0.1.2` and updated `e2e`, scratch crate, and docs dependency pins to `v0.18.0`.
- **Migrate static verification to `unsloppy` `v0.6.0` (`unsloppy.toml`, `mise.toml`, `.gitlab-ci.yml`, `.gitignore`)**: Replaced standalone `deslop` / `cargo-deslopfy` config (`e2e/deslopfy.toml`), mise tasks, and GitLab CI job with `unsloppy` `v0.6.0`.

## [0.1.1] - 2026-12-15

### Changed

- **Inspector & `pagearena` performance (`src/inspector/content.ts`, `src/shared/browser/pagearena.ts`)**: Throttled pointer-move element picking with `requestAnimationFrame` + `hovered` short-circuiting and a per-session `WeakMap` cache; hoisted a shared `TextEncoder`, replaced `Array.from(childNodes).map(...)` with direct sibling traversal, and removed O(N²) `<li>` indexing inside lists.
- **Recorder background storage & preview (`src/recorder/background.ts`, `src/ui/views/record.ts`)**: Added a write-through in-memory state cache, batched `storage.local` reads into a single IPC call, avoided waking `storage.local` on `tabs.onUpdated`/`tabs.onRemoved` when recording is inactive, and computed code previews locally without duplicate IPC round-trips.
- **Stream view lifecycle & DOM updates (`src/ui/panel.ts`, `src/ui/views/stream.ts`, `src/inspector/background.ts`)**: Started in-page stream monitoring lazily on Stream tab `show()` (stopping on `hide()`/`pagehide`), guarded `STREAM_EMIT` against inactive tabs, cleaned up `streamBuffers` on `tabs.onRemoved`, wrapped `console.error` serialization in `try/catch`, kept the filter toolbar mounted, and batched incremental row appends via `requestAnimationFrame`.
- **Selector generation & fingerprint probe (`src/shared/selectors.ts`, `src/inspector/probe.ts`)**: Evaluated `roleNameXPath`/`countXPath` before `countRoleName`, deduplicated CSS uniqueness `querySelectorAll` passes, parallelized `probePage` async checks via `Promise.all`, bounded inline `<script>` scanning to the first 50 elements, and reused a single `Object.getOwnPropertyNames(window)` scan.

### Previous Unreleased Notes

### Changed

- The e2e crate and its scratch crate track seleniumbase-rs `main` (the lockfile holds the commit) instead of tag `v0.8.0`.
- Extension storage is read with `stored` (it was `get`).
- `launch` returns `Result` instead of panicking. `Server`, `Scratch` and `Ext` implement `Debug`; `Ext` omits the page.
- `Server::start`, `Scratch::new`, `Scratch::add_test`, `Scratch::cargo`, and `Ext::open`, `call`, `ok`, `tab_id_for`, `snapshot`, `recorder` and `run_script` return `Result` instead of panicking.
- The source is strict TypeScript (`src/`, `scripts/`, `tests/`), bundled by Bun into the same `dist/` layout.
  `bun run typecheck` and `bun run lint` check it; `any` needs a `// any: <why>` comment.
- The exports are written for seleniumbase-rs 0.7.0: a pure CDP program starts with `use seleniumbase_rs::tokio;`
  and a BaseCase program with `use seleniumbase_rs::{tokio, BaseCase, BrowserConfig};`, before `#[tokio::main]` or
  `#[tokio::test]`. A pure CDP test types into a field with `type_text` alone (it empties the field first, so the
  `clear()` before it is gone), and the e2e crate compiles the exports against tag `v0.7.0`.
- The e2e crate's scratch crate, where the exports are compiled and run, depends on seleniumbase-rs alone (no
  `tokio` line), which proves the `use seleniumbase_rs::tokio;` import; its browser checks read the Chrome major
  version from the user agent instead of expecting Chrome 155.
- The Page tab's JSON is the 0.7.0 `Fingerprint` (fingerprint API v2): one object each for the screen, the WebGL
  strings and the device counts. Every setting the page answers is its plain value and one it cannot tell is left
  out; `languages` is now `navigator.languages` (`en-US,en`) and `accept_languages` carries the weights; the device
  counts are written only when all three are known; `client_hints` is `"off"` on a secure page of a browser with no
  `navigator.userAgentData`.

### Added

- Page tab: **Capture again**, **Export** (`fingerprint-<host>-<date>.json`, an `<a download>` Blob, no new
  permission) and **Import**, which checks a `.json` file as fingerprint API v2 (the flat 0.4 shape is refused, naming
  the field) and compares it with the page: setting, file value, page value, and match, differs or not observable.
  `tests/golden/fingerprints` pins the JSON written for three recorded probes and holds the accepted and refused
  cases that the e2e crate also reads with seleniumbase-rs 0.7.0.

- One Manifest V3 source tree built by `scripts/build.ts` into `dist/chrome` (Chrome, Edge) and `dist/firefox`,
  with a zip of each.
- Recorder: clicks, double clicks, typing, selects, checkboxes, key presses, file inputs (names only) and
  optional scrolls; edit, reorder and delete steps; export as a seleniumbase-rs pure CDP test, a BaseCase test
  or a Chrome DevTools Recorder JSON file.
- Inspector: an element picker with selectors and their match counts, calls for both engines, and a
  "what this page sees" report that copies as `Fingerprint`-shaped JSON.
- Chrome DevTools Recorder export plugin ("seleniumbase-rs (pure CDP)" and "(BaseCase)").
- Selector generation that prefers test ids, ids, names, aria labels, role plus name and short stable CSS, checks
  every candidate for uniqueness, and never uses generated-looking classes or ids.
- Placeholders for the live bridge (`src/bridge`) and the in-browser converter (`src/converter`).
