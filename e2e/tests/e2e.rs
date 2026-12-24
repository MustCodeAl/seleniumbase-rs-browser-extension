//! End to end: the companion extension in a real Chrome, driven from Rust through
//! seleniumbase-rs's pure CDP engine.
//!
//! Run with `mise run e2e` (it builds `dist/chrome-e2e` first), or
//!
//! ```text
//! bun run scripts/build.ts --e2e
//! cd e2e && cargo test --test e2e -- --ignored --test-threads=1
//! ```
//!
//! Each browser test starts its own Chrome and takes a minute or two. Run one at
//! a time. `parity_with_the_action_recorder` needs no browser and runs always.

use std::path::PathBuf;
use std::time::Duration;

use sbrs_companion_e2e::fixtures::Server;
use sbrs_companion_e2e::lab::{
    EDGE, Ext, dist, eventually, launch, load_extension, repo_root, step_types,
};
use sbrs_companion_e2e::scratch::{Scratch, headless};
use seleniumbase_rs::api::recorder::{ActionRecorder, RecordedCommand};
use seleniumbase_rs::sb_cdp::Key;
use seleniumbase_rs_stealth::identity::fingerprint::{
    BrowserType, Fingerprint, OsType, ScreenSize,
};
use serde_json::{Value, json};

fn golden(name: &str) -> PathBuf {
    repo_root().join("tests").join("golden").join(name)
}

/// The extension's generators write the same programs as `ActionRecorder` for the
/// actions both know. `tests/golden/` holds what `ActionRecorder` writes; the
/// bun tests hold the extension's generators to the same files. Set
/// `UPDATE_GOLDEN=1` to rewrite them from `ActionRecorder` (after a change to it).
#[test]
fn parity_with_the_action_recorder() {
    let actions: Vec<Value> = serde_json::from_str(
        &std::fs::read_to_string(golden("parity-actions.json")).expect("the actions file"),
    )
    .expect("valid JSON");
    let mut recorder = ActionRecorder::default();
    for action in &actions {
        recorder.record(RecordedCommand::from_parts(
            action["name"].as_str().expect("a name"),
            action["target"].as_str(),
            action["value"].as_str(),
        ));
    }
    let cases = [
        (
            "parity-cdp-test.rs.txt",
            recorder.to_cdp_test("recorded_test"),
        ),
        ("parity-cdp-main.rs.txt", recorder.to_cdp_script()),
        (
            "parity-basecase-test.rs.txt",
            recorder.to_rust_test("recorded_test"),
        ),
        ("parity-basecase-main.rs.txt", recorder.to_rust_script()),
    ];
    for (file, produced) in cases {
        if std::env::var_os("UPDATE_GOLDEN").is_some() {
            std::fs::write(golden(file), &produced).expect("writes the golden file");
        }
        let expected = std::fs::read_to_string(golden(file)).expect("the golden file");
        assert_eq!(
            produced, expected,
            "{file} no longer matches ActionRecorder"
        );
    }
}

/// The `.json` files of `tests/golden/fingerprints/<dir>` as (name, text), sorted.
fn fingerprint_files(dir: &str) -> Vec<(String, String)> {
    let path = golden("fingerprints").join(dir);
    let mut files: Vec<(String, String)> = std::fs::read_dir(&path)
        .unwrap_or_else(|error| panic!("{}: {error}", path.display()))
        .map(|entry| entry.expect("a directory entry").path())
        .filter(|file| file.extension().is_some_and(|ext| ext == "json"))
        .map(|file| {
            let name = file
                .file_name()
                .expect("a name")
                .to_string_lossy()
                .into_owned();
            (
                name,
                std::fs::read_to_string(&file).expect("a readable file"),
            )
        })
        .collect();
    files.sort();
    files
}

/// Two JSON values are the same when their numbers are the same number, whether
/// the Rust side writes `8` or `8.0`.
fn same_json(left: &Value, right: &Value) -> bool {
    match (left, right) {
        (Value::Number(left_num), Value::Number(right_num)) => {
            left_num.as_f64() == right_num.as_f64()
        }
        (Value::Array(left_items), Value::Array(right_items)) => {
            left_items.len() == right_items.len()
                && left_items
                    .iter()
                    .zip(right_items)
                    .all(|(left_item, right_item)| same_json(left_item, right_item))
        }
        (Value::Object(left_map), Value::Object(right_map)) => {
            left_map.len() == right_map.len()
                && left_map.iter().all(|(key, left_val)| {
                    right_map
                        .get(key)
                        .is_some_and(|right_val| same_json(left_val, right_val))
                })
        }
        _ => left == right,
    }
}

/// The JSON the Page tab writes for the recorded probe results of
/// `tests/golden/fingerprints/probes` (`bun test tests/fingerprint.test.ts` pins the
/// text of each) is a seleniumbase-rs 0.7.0 `Fingerprint`: it deserialises, every
/// setting survives a round trip through the core unchanged, and the core's own JSON
/// reads back as the same fingerprint. Needs no browser.
#[test]
fn the_json_the_page_tab_writes_is_a_seleniumbase_rs_fingerprint() {
    let files = fingerprint_files("page");
    assert!(files.len() >= 3, "the pinned files: {files:?}");
    for (name, text) in &files {
        let written: Value = serde_json::from_str(text).expect("valid JSON");
        let fingerprint: Fingerprint = serde_json::from_str(text)
            .unwrap_or_else(|error| panic!("{name}: seleniumbase-rs 0.7.0 refuses it: {error}"));
        let again = serde_json::to_value(&fingerprint).expect("a Fingerprint serialises");
        for (key, value) in written.as_object().expect("a JSON object") {
            let kept = again
                .get(key)
                .unwrap_or_else(|| panic!("{name}: `{key}` was dropped by the core"));
            assert!(
                same_json(value, kept),
                "{name}: `{key}` was written as {value} and the core has {kept}"
            );
        }
        let back: Fingerprint = serde_json::from_value(again).expect("the core reads its own JSON");
        assert_eq!(back, fingerprint, "{name}");
    }

    let read = |name: &str| -> Fingerprint {
        let (_, text) = fingerprint_files("page")
            .into_iter()
            .find(|(file, _)| file == name)
            .unwrap_or_else(|| panic!("{name} is pinned"));
        serde_json::from_str(&text).expect("a Fingerprint")
    };
    let mac = read("chrome-macos.json");
    assert_eq!(mac.browser_type(), BrowserType::Chromium);
    assert_eq!(mac.os_type(), OsType::Macos);
    assert_eq!(mac.core_version(), Some(155));
    assert_eq!(mac.screen().value(), Some(&ScreenSize::new(1512, 982)));
    assert_eq!(mac.languages().as_str(), Some("en-US,en"));
    assert_eq!(mac.accept_languages().as_str(), Some("en-US,en;q=0.9"));
    assert!(mac.client_hints().is_value());
    assert_eq!(mac.media_devices().value().map(|d| d.video_inputs), Some(1));

    let firefox = read("firefox-linux.json");
    assert_eq!(firefox.browser_type(), BrowserType::Firefox);
    assert_eq!(firefox.os_type(), OsType::Linux);
    // Firefox emits "off" because omitting Client Hints would mean natural, whereas absent deviceMemory stays natural.
    assert!(firefox.client_hints().is_off());
    assert!(firefox.device_memory().is_natural());

    let phone = read("chrome-android.json");
    assert_eq!(phone.os_type(), OsType::Android);
    assert_eq!(phone.pixel_ratio().value(), Some(&2.625));
}

/// The extension's own checks of a fingerprint file (`src/shared/fingerprint/fingerprint-file.ts`)
/// agree with seleniumbase-rs 0.7.0 on the shared cases: every accepted case
/// deserialises, every refused one does not. Needs no browser.
#[test]
fn the_extension_and_seleniumbase_rs_agree_on_which_fingerprint_files_are_valid() {
    let cases = |file: &str| -> Vec<Value> {
        let text = std::fs::read_to_string(golden("fingerprints").join(file)).expect("the cases");
        serde_json::from_str(&text).expect("a JSON list")
    };
    let accepted = cases("accepted.json");
    let refused = cases("refused.json");
    assert!(accepted.len() >= 5 && refused.len() >= 10);
    for case in &accepted {
        let name = case["name"].as_str().expect("a name");
        if let Err(error) = serde_json::from_value::<Fingerprint>(case["fingerprint"].clone()) {
            panic!("accepted by the extension, refused by seleniumbase-rs 0.7.0: {name}: {error}");
        }
    }
    for case in &refused {
        let name = case["name"].as_str().expect("a name");
        assert!(
            serde_json::from_value::<Fingerprint>(case["fingerprint"].clone()).is_err(),
            "refused by the extension, accepted by seleniumbase-rs 0.7.0: {name}"
        );
    }
}

fn require_dist(name: &str) {
    assert!(
        dist(name).join("manifest.json").exists(),
        "dist/{name} is not built; run `bun run scripts/build.ts --e2e`"
    );
}

#[tokio::test]
#[ignore = "launches a real Chrome and loads the extension into it"]
async fn records_exports_and_replays_in_chrome() {
    require_dist("chrome-e2e");
    let server = Server::start().expect("bind a loopback port");
    let browser = launch(None).await.expect("the browser starts");
    let id = load_extension(&browser, &dist("chrome-e2e"))
        .await
        .expect("Chrome loads the extension");
    let page = browser
        .default_page()
        .await
        .expect("a tab")
        .with_timeout(Duration::from_secs(20));
    page.goto(server.url("/")).await.expect("the fixture loads");
    let ext = Ext::open(&browser, &id, "ui/panel.html")
        .await
        .expect("the extension page opens");
    let tab = ext
        .tab_id_for(&server.base())
        .await
        .expect("the tab is listed");
    let _ = server.take_log();

    let ping = ext
        .ok("core/ping", json!({}))
        .await
        .expect("the background accepts it");
    assert_eq!(ping["browser"], json!("chrome"));

    let started = ext
        .ok("recorder/start", json!({ "tabId": tab }))
        .await
        .expect("the background accepts it");
    assert_eq!(started["active"], json!(true));

    page.locator("#email")
        .click()
        .await
        .expect("focus the email");
    page.locator("#email")
        .type_text("alice@example.com")
        .await
        .expect("type the email");
    page.locator("#pw")
        .click()
        .await
        .expect("focus the password");
    page.locator("#pw")
        .type_text("hunter2")
        .await
        .expect("type the password");
    // A real click on an option of a list box (a headless browser has no popup
    // for a drop-down, so the fixture's select is a list box); the browser fires
    // a trusted change event, as it does for a person.
    page.locator("#color option[value=g]")
        .click()
        .await
        .expect("choose Green");
    page.locator("#agree").click().await.expect("tick the box");
    page.locator("[data-test=go]")
        .click()
        .await
        .expect("press Go");
    page.locator("[name=q]")
        .type_text("rust")
        .await
        .expect("type the query");
    page.locator("[name=q]")
        .press(Key::Enter)
        .await
        .expect("press Enter");
    eventually("the second page", Duration::from_secs(15), || async {
        let href = page.evaluate("location.href").await.ok()?;
        let ready = page.evaluate("document.readyState").await.ok()?;
        (href.as_str()?.contains("/next?q=rust") && ready == json!("complete")).then_some(())
    })
    .await;
    // Wait until RECORDER_HELLO marks the Enter step as navigating so the reinjected
    // content script is attached before clicking `#back`.
    eventually(
        "the content script on the second page",
        Duration::from_secs(10),
        || async {
            let state = ext.recorder().await.ok()?;
            let last = state["steps"].as_array()?.last()?;
            let attached = state["warning"].is_null()
                && last["type"] == json!("keyPress")
                && last["navigates"] == json!(true);
            attached.then_some(())
        },
    )
    .await;
    page.locator("#back").click().await.expect("follow Back");
    eventually("the first page again", Duration::from_secs(15), || async {
        let href = page
            .evaluate("location.pathname + location.search")
            .await
            .ok()?;
        let ready = page.evaluate("document.readyState").await.ok()?;
        (href == json!("/") && ready == json!("complete")).then_some(())
    })
    .await;
    // Wait for the Back click step and its navigation marker before stopping
    // so `recorder/stop` does not drop the in-flight step.
    eventually(
        "the Back click step and navigation",
        Duration::from_secs(10),
        || async {
            let state = ext.recorder().await.ok()?;
            let steps = state["steps"].as_array()?;
            let last = steps.last()?;
            let recorded = steps.len() == 9
                && last["type"] == json!("click")
                && last["navigates"] == json!(true);
            recorded.then_some(())
        },
    )
    .await;

    let stopped = ext
        .ok("recorder/stop", json!({}))
        .await
        .expect("the background accepts it");
    assert_eq!(stopped["active"], json!(false));
    let state = ext.recorder().await.expect("the recorder answers");
    let types = step_types(&state);
    println!("recorded steps: {types:?}");
    assert_eq!(
        types,
        [
            "navigate", "change", "change", "select", "check", "click", "change", "keyPress",
            "click"
        ],
        "{state:#}"
    );
    let steps = state["steps"].as_array().expect("steps");
    assert_eq!(steps[1]["value"], json!("alice@example.com"));
    assert_eq!(steps[2]["sensitive"], json!(true));
    assert_eq!(steps[2]["value"], json!(""));
    assert!(
        !state.to_string().contains("hunter2"),
        "the password was recorded"
    );
    assert_eq!(steps[3]["text"], json!("Green"));
    assert_eq!(steps[7]["key"], json!("Enter"));

    let panel = Ext::open(
        &browser,
        &id,
        &format!("ui/panel.html?tabId={tab}&view=record"),
    )
    .await
    .expect("the extension page opens");
    eventually(
        "the steps in the panel",
        Duration::from_secs(10),
        || async {
            let count = panel
                .run_script("document.querySelectorAll('#view-record ol.steps li').length")
                .await
                .ok()?;
            (count == json!(9)).then_some(())
        },
    )
    .await;
    assert_eq!(
        panel
            .run_script("[...document.querySelectorAll('[role=tab]')].map(t => t.textContent)")
            .await
            .expect("the script runs"),
        json!([
            "Record",
            "Inspect",
            "Diagnostics",
            "Page",
            "Stream",
            "Convert",
            "Bridge"
        ])
    );
    panel
        .snapshot("panel-record")
        .await
        .expect("the screenshot is saved");

    let recorded_log = server.take_log();
    println!("page saw while recording: {recorded_log:?}");
    assert_eq!(
        recorded_log,
        [
            "go {\"email\":\"alice@example.com\",\"pwlen\":7,\"color\":\"g\",\"agree\":true}",
            "submit q=rust",
            "load /next?q=rust",
            "back clicked",
            "load /",
        ]
    );

    let cdp = ext
        .ok(
            "recorder/export",
            json!({ "format": "cdp", "name": "e2e flow", "entry": "test" }),
        )
        .await
        .expect("the background accepts it");
    let cdp_text = cdp["text"].as_str().expect("text").to_owned();
    println!("--- exported (pure CDP) ---\n{cdp_text}");
    assert_eq!(cdp["filename"], json!("e2e_flow.rs"));
    for expected in [
        &format!("page.goto(\"{}\").await?;", server.url("/")),
        "page.locator(\"#email\").type_text(\"alice@example.com\").await?;",
        "// the value of this field was not recorded: set RECORDED_PASSWORD",
        "page.locator(\"#pw\").type_text(std::env::var(\"RECORDED_PASSWORD\").unwrap_or_default()).await?;",
        "page.locator(\"#color\").select_option(SelectBy::Text(\"Green\")).await?;",
        "page.locator(\"#agree\").check().await?;",
        "page.locator(\"[data-test=\\\"go\\\"]\").click().await?;",
        "page.locator(\"[data-testid=\\\"query\\\"]\").type_text(\"rust\").await?;",
        "page.locator(\"[data-testid=\\\"query\\\"]\").press(Key::Enter).await?;",
        "page.locator(\"#back\").click().await?;",
    ] {
        assert!(
            cdp_text.contains(expected),
            "missing {expected}\n{cdp_text}"
        );
    }
    assert!(!cdp_text.contains("hunter2"));
    // `Locator::type_text` empties the field first, so the export does not clear it as well.
    assert!(
        !cdp_text.contains(".clear()"),
        "a field is cleared before type_text\n{cdp_text}"
    );
    let basecase = ext
        .ok(
            "recorder/export",
            json!({ "format": "basecase", "name": "e2e flow", "entry": "test" }),
        )
        .await
        .expect("the background accepts it");
    let basecase_text = basecase["text"].as_str().expect("text").to_owned();
    println!("--- exported (BaseCase) ---\n{basecase_text}");
    assert!(basecase_text.contains("sb.select_option_by_text(\"#color\", \"Green\").await?;"));
    assert!(
        basecase_text
            .contains("sb.send_keys(\"[data-testid=\\\"query\\\"]\", \"\\u{e007}\").await?;")
    );
    let replay = ext
        .ok(
            "recorder/export",
            json!({ "format": "devtools", "name": "e2e flow" }),
        )
        .await
        .expect("the background accepts it");
    let replay_json: Value =
        serde_json::from_str(replay["text"].as_str().expect("text")).expect("JSON");
    assert_eq!(replay_json["title"], json!("e2e flow"));
    assert_eq!(replay_json["steps"][0]["type"], json!("setViewport"));
    assert_eq!(replay_json["steps"][1]["type"], json!("navigate"));
    assert!(!replay.to_string().contains("hunter2"));

    browser.close().await.expect("Chrome closes");

    // Patch only headless mode so replaying locally does not open a browser window.
    let scratch = Scratch::new().expect("the scratch crate is created");
    scratch
        .add_test("recorded", &headless(&cdp_text))
        .expect("writes the test");
    scratch
        .add_test("recorded_basecase", &basecase_text)
        .expect("writes the test");
    let (built, output) = scratch
        .cargo(&["test", "--no-run"], &[])
        .await
        .expect("cargo starts");
    assert!(built, "the exported tests do not compile:\n{output}");
    println!("the exported pure CDP test and BaseCase test compile");

    let (passed, output) = scratch
        .cargo(
            &["test", "--test", "recorded", "--", "--nocapture"],
            &[("RECORDED_PASSWORD", "hunter2")],
        )
        .await
        .expect("cargo starts");
    assert!(passed, "the exported test failed:\n{output}");
    println!("the exported pure CDP test passed against the fixture");
    let mut replayed_log = server.take_log();
    println!("page saw while replaying: {replayed_log:?}");
    if replayed_log.first().map(String::as_str) == Some("load /") {
        replayed_log.remove(0);
    }
    assert_eq!(
        replayed_log, recorded_log,
        "the replay did not do what the recording did"
    );
}

const PROBES: &[&str] = &[
    "deep-1",
    "deep-2",
    "named",
    "dup-1",
    "dup-2",
    "dotted",
    "digit",
    "spaced",
    "quoted",
    "backslash",
    "link-text",
    "twice-1",
    "twice-2",
    "item-1",
    "item-2",
    "icon-button",
    "generated",
    "react-id",
    "href-link",
    "inside-odd-id",
    "aria",
];

#[tokio::test]
#[ignore = "launches a real Chrome and loads the extension into it"]
async fn inspector_selectors_match_one_element_each() {
    require_dist("chrome-e2e");
    require_dist("chrome");
    let server = Server::start().expect("bind a loopback port");
    let browser = launch(None).await.expect("the browser starts");
    let id = load_extension(&browser, &dist("chrome-e2e"))
        .await
        .expect("loads e2e");
    let store_id = load_extension(&browser, &dist("chrome"))
        .await
        .expect("loads the store build");
    let page = browser
        .default_page()
        .await
        .expect("a tab")
        .with_timeout(Duration::from_secs(20));
    page.goto(server.url("/messy")).await.expect("loads");
    let ext = Ext::open(&browser, &id, "ui/panel.html")
        .await
        .expect("the extension page opens");
    let tab = ext
        .tab_id_for(&server.base())
        .await
        .expect("the tab is listed");

    let mut checked = 0;
    let mut unique = 0;
    let mut previous = 0_u64;
    for probe in PROBES {
        ext.ok("inspector/pick", json!({ "tabId": tab }))
            .await
            .expect("the background accepts it");
        eventually("the inspector overlay", Duration::from_secs(5), || async {
            let mounted = page
                .evaluate("document.querySelector('sbrs-inspector') !== null")
                .await
                .ok()?;
            (mounted == json!(true)).then_some(())
        })
        .await;
        page.locator(format!("[data-probe=\"{probe}\"]"))
            .click()
            .await
            .unwrap_or_else(|error| panic!("clicking {probe}: {error}"));
        let last = eventually(
            &format!("the pick of {probe}"),
            Duration::from_secs(10),
            || async {
                let reply = ext.ok("inspector/last", json!({})).await.ok()?;
                let last = reply["last"].clone();
                (last["at"].as_u64()? > previous).then_some(last)
            },
        )
        .await;
        previous = last["at"].as_u64().expect("a time");
        let candidates = last["candidates"].as_array().expect("candidates");
        assert!(!candidates.is_empty(), "{probe}: no selectors");
        assert!(
            last["best"].is_string(),
            "{probe}: no selector matches only this element: {last}"
        );
        for candidate in candidates {
            let value = candidate["value"].as_str().expect("value");
            for generated in ["css-1x2y3z", "sc-bdfBwQ", ":r1:", "css-9z8y7x"] {
                assert!(
                    !value.contains(generated),
                    "{probe}: {value} uses {generated}"
                );
            }
            if candidate["unique"] != json!(true) {
                continue;
            }
            let syntax = candidate["syntax"].as_str().expect("syntax");
            if syntax == "aria" {
                continue;
            }
            let script = format!(
                "(() => {{ const v = {value}; const s = {syntax}; let found = [];
                   if (s === 'css') found = [...document.querySelectorAll(v)];
                   else if (s === 'xpath') {{ const r = document.evaluate(v, document, null, 7, null); for (let i = 0; i < r.snapshotLength; i++) found.push(r.snapshotItem(i)); }}
                   else if (s === 'link') {{ const t = v.slice(v.indexOf('=') + 1); found = [...document.querySelectorAll('a')].filter(a => a.textContent.replace(/[ \\t\\r\\n]+/g, ' ').trim() === t); }}
                   return {{ count: found.length, probe: found[0] ? (found[0].closest('[data-probe]') || found[0]).getAttribute('data-probe') : null }};
                 }})()",
                value = serde_json::to_string(value).expect("a string"),
                syntax = serde_json::to_string(syntax).expect("a string"),
            );
            let seen = page
                .evaluate(&script)
                .await
                .unwrap_or_else(|error| panic!("the check runs: {error}\n{script}"));
            assert_eq!(
                seen["count"],
                json!(1),
                "{probe}: {syntax} {value} matches {seen}"
            );
            assert_eq!(
                seen["probe"],
                json!(probe),
                "{probe}: {syntax} {value} found another element"
            );
            unique += 1;
        }
        checked += 1;
        // Dismiss the picker panel with Escape so it does not intercept the next pick.
        page.locator("body").press(Key::Escape).await.ok();
        eventually(
            "the inspector overlay to close",
            Duration::from_secs(5),
            || async {
                let gone = page
                    .evaluate("document.querySelector('sbrs-inspector') === null")
                    .await
                    .ok()?;
                (gone == json!(true)).then_some(())
            },
        )
        .await;
    }
    println!("{checked} elements picked; {unique} selectors checked to match exactly that element");
    assert_eq!(checked, PROBES.len());
    assert!(unique >= PROBES.len() * 2);

    let report = ext
        .ok("inspector/probe", json!({ "tabId": tab }))
        .await
        .expect("the background accepts it");
    let probe = &report["probe"];
    println!("page report: {probe:#}");
    // The installed Chrome sets the version: read its major from the user agent, so a run
    // does not depend on one Chrome release.
    let chrome_major: u32 = probe["navigator"]["userAgent"]
        .as_str()
        .expect("ua")
        .split("Chrome/")
        .nth(1)
        .and_then(|rest| rest.split('.').next())
        .and_then(|major| major.parse().ok())
        .expect("a Chrome/<major> token in the user agent");

    assert!(
        probe["headless"]["markers"]
            .as_array()
            .expect("markers")
            .iter()
            .any(|m| m == "ua_headless")
    );
    assert!(probe["navigator"]["hardwareConcurrency"].is_number());
    assert!(probe["timezone"]["name"].is_string());
    assert!(probe["canvas"]["hash"].is_string());
    let fingerprint: Fingerprint = serde_json::from_value(report["fingerprint"].clone())
        .expect("the Fingerprint JSON deserialises into seleniumbase-rs's Fingerprint");
    println!("fingerprint JSON: {}", report["fingerprint"]);
    assert_eq!(
        fingerprint.user_agent().as_str(),
        probe["navigator"]["userAgent"].as_str()
    );
    assert_eq!(fingerprint.core_version(), Some(chrome_major));
    let screen = fingerprint.screen().value().expect("the screen");
    assert_eq!(
        probe["screen"]["width"].as_u64(),
        Some(u64::from(screen.width))
    );
    assert_eq!(
        probe["screen"]["height"].as_u64(),
        Some(u64::from(screen.height))
    );
    assert_eq!(report["fingerprint"]["browser_type"], json!("chromium"));
    assert_eq!(report["fingerprint"]["os_type"], json!("Macos"));

    // The store build omits host permissions, so probing must return an explicit access error.
    let store = Ext::open(&browser, &store_id, "ui/panel.html")
        .await
        .expect("the extension page opens");
    let ping = store
        .ok("core/ping", json!({}))
        .await
        .expect("the background accepts it");
    assert!(
        ping["name"]
            .as_str()
            .expect("name")
            .starts_with("seleniumbase-rs Companion")
    );
    let denied = store
        .call(json!({ "type": "inspector/probe", "tabId": tab }))
        .await
        .expect("the page runs the message");
    println!("store build, no access: {denied}");
    assert_eq!(denied["ok"], json!(false));
    assert!(
        denied["error"]
            .as_str()
            .expect("error")
            .contains("no access")
    );

    for view in ["inspect", "page"] {
        let panel = Ext::open(
            &browser,
            &id,
            &format!("ui/panel.html?tabId={tab}&view={view}"),
        )
        .await
        .expect("the extension page opens");
        eventually(
            &format!("the {view} view"),
            Duration::from_secs(15),
            || async {
                let shown = panel
                    .run_script(&format!(
                        "document.querySelectorAll('#view-{view} .row, #view-{view} table tr').length"
                    ))
                    .await
                    .ok()?;
                (shown.as_i64()? > 3).then_some(())
            },
        )
        .await;
        let shown = panel.run_script(&format!(
            "document.querySelector('#notice').textContent + ' | ' + document.querySelector('#view-{view}').innerText.slice(0, 300)"
        )).await.expect("the script runs");
        println!("the {view} view shows: {shown}");
        panel
            .snapshot(&format!("panel-{view}"))
            .await
            .expect("the screenshot is saved");
    }

    // Smoke-check the remaining registered tabs: Diagnostics, Stream, Convert, and Bridge.
    {
        let diag_panel = Ext::open(
            &browser,
            &id,
            &format!("ui/panel.html?tabId={tab}&view=diagnostics"),
        )
        .await
        .expect("diagnostics panel opens");
        eventually(
            "diagnostics inspect button",
            Duration::from_secs(10),
            || async {
                let ready = diag_panel
                    .run_script(
                        "Boolean(document.querySelector('#view-diagnostics button.primary'))",
                    )
                    .await
                    .ok()?;
                (ready == json!(true)).then_some(())
            },
        )
        .await;
        diag_panel
            .run_script("document.querySelector('#view-diagnostics button.primary').click()")
            .await
            .expect("clicks diagnostics button");
        eventually("diagnostics report cards", Duration::from_secs(15), || async {
            let ok = diag_panel
                .run_script("document.querySelector('#view-diagnostics').innerText.includes('Anti-Bot Stealth Score')")
                .await
                .ok()?;
            (ok == json!(true)).then_some(())
        })
        .await;
    }

    {
        let stream_panel = Ext::open(
            &browser,
            &id,
            &format!("ui/panel.html?tabId={tab}&view=stream"),
        )
        .await
        .expect("stream panel opens");
        eventually("stream controls", Duration::from_secs(10), || async {
            let text = stream_panel
                .run_script("document.querySelector('#view-stream').innerText")
                .await
                .ok()?;
            let s = text.as_str()?;
            (s.contains("All (") && s.contains("Network (")).then_some(())
        })
        .await;
    }

    {
        let convert_panel = Ext::open(
            &browser,
            &id,
            &format!("ui/panel.html?tabId={tab}&view=convert"),
        )
        .await
        .expect("convert panel opens");
        eventually("convert textarea", Duration::from_secs(10), || async {
            let ready = convert_panel
                .run_script("Boolean(document.querySelector('#conv-source'))")
                .await
                .ok()?;
            (ready == json!(true)).then_some(())
        })
        .await;
        convert_panel
            .run_script(
                "(() => { const el = document.querySelector('#conv-source'); el.value = 'self.open(\"https://example.com\")'; el.dispatchEvent(new Event('input', { bubbles: true })); document.querySelector('#view-convert button.primary').click(); })()",
            )
            .await
            .expect("runs conversion");
        eventually("converted rust output", Duration::from_secs(10), || async {
            let code = convert_panel
                .run_script("document.querySelector('#view-convert pre code')?.textContent ?? ''")
                .await
                .ok()?;
            code.as_str()?.contains("example.com").then_some(())
        })
        .await;
    }

    {
        let bridge_panel = Ext::open(
            &browser,
            &id,
            &format!("ui/panel.html?tabId={tab}&view=bridge"),
        )
        .await
        .expect("bridge panel opens");
        eventually("bridge controls", Duration::from_secs(10), || async {
            let ok = bridge_panel
                .run_script(
                    "Boolean(document.querySelector('#bridge-transport') && document.querySelector('#bridge-url') && document.querySelector('#view-bridge [role=\"status\"]'))",
                )
                .await
                .ok()?;
            (ok == json!(true)).then_some(())
        })
        .await;
    }

    let panel = Ext::open(
        &browser,
        &id,
        &format!("ui/panel.html?tabId={tab}&view=page"),
    )
    .await
    .expect("the extension page opens");
    eventually(
        "the Page tab's buttons",
        Duration::from_secs(20),
        || async {
            let names = panel
                .run_script("[...document.querySelectorAll('#view-page button')].map(b => b.getAttribute('aria-label') || b.textContent).join('|')")
                .await
                .ok()?;
            let names = names.as_str()?.to_owned();
            [
                "Capture again",
                "Copy Fingerprint JSON",
                "Export Fingerprint JSON as a file",
                "Import a Fingerprint JSON file",
            ]
            .iter()
            .all(|label| names.contains(label))
            .then_some(())
        },
    )
    .await;
    let saved = panel.run_script(r#"(async () => {
        const saved = [];
        const blobs = new Map();
        const click = HTMLAnchorElement.prototype.click;
        const create = URL.createObjectURL;
        HTMLAnchorElement.prototype.click = function () { saved.push({ name: this.download, href: this.href }); };
        URL.createObjectURL = (blob) => { const url = create.call(URL, blob); blobs.set(url, blob); return url; };
        try {
            [...document.querySelectorAll('#view-page button')].find(b => b.textContent === 'Export').click();
        } finally {
            HTMLAnchorElement.prototype.click = click;
            URL.createObjectURL = create;
        }
        return { name: saved[0].name, text: await blobs.get(saved[0].href).text() };
    })()"#).await.expect("the script runs");
    let file_name = saved["name"].as_str().expect("a file name");
    let file_text = saved["text"].as_str().expect("the file's text");
    println!("exported {file_name}:\n{file_text}");
    assert!(
        file_name.starts_with("fingerprint-127.0.0.1-") && file_name.ends_with(".json"),
        "{file_name}"
    );
    let exported: Fingerprint = serde_json::from_str(file_text)
        .expect("the exported file is a seleniumbase-rs 0.7.0 Fingerprint");
    assert_eq!(exported.core_version(), Some(chrome_major));
    let compared = panel
        .run_script(&format!(
            r#"(async () => {{
            const pick = async (name, text) => {{
                const input = document.querySelector('#view-page input[type=file]');
                const files = new DataTransfer();
                files.items.add(new File([text], name, {{ type: 'application/json' }}));
                input.files = files.files;
                input.dispatchEvent(new Event('change'));
                await new Promise(resolve => setTimeout(resolve, 500));
                const alert = document.querySelector('#view-page [role=alert]');
                const status = document.querySelector('#view-page section.compare [role=status]');
                return {{
                    alert: alert ? alert.innerText : null,
                    rows: document.querySelectorAll('#view-page section.compare tbody tr').length,
                    summary: status ? status.innerText : null,
                }};
            }};
            return {{
                old: await pick('old.json', '{{"screen_width":1920,"flags":{{}}}}'),
                same: await pick('same.json', {text}),
            }};
        }})()"#,
            text = serde_json::to_string(file_text).expect("a string"),
        ))
        .await
        .expect("the script runs");
    println!("import: {compared}");
    let refused = compared["old"]["alert"]
        .as_str()
        .expect("an alert for the old shape");
    assert!(
        refused.contains("`screen_width`") && refused.contains("old flat shape"),
        "{refused}"
    );
    assert_eq!(compared["old"]["rows"], json!(0));
    assert_eq!(compared["same"]["alert"], json!(null));
    assert!(compared["same"]["rows"].as_i64().expect("a row count") > 15);
    let summary = compared["same"]["summary"].as_str().expect("a summary");
    assert!(
        summary.contains(" match, 0 differ, 0 not observable."),
        "{summary}"
    );
    panel
        .snapshot("panel-page-import")
        .await
        .expect("the screenshot is saved");

    // Call the registered plugin directly because Chrome only exposes the
    // DevTools Recorder API inside an open DevTools window.
    let plugin = Ext::open(&browser, &id, "devtools-recorder/devtools.html")
        .await
        .expect("the extension page opens");
    let recording = json!({
        "title": "From DevTools",
        "steps": [
            { "type": "setViewport", "width": 1100, "height": 800, "deviceScaleFactor": 1, "isMobile": false, "hasTouch": false, "isLandscape": false },
            { "type": "navigate", "url": server.url("/"), "assertedEvents": [{ "type": "navigation", "url": server.url("/"), "title": "x" }] },
            { "type": "click", "target": "main", "selectors": [["aria/Go[role=\"button\"]"], ["#go"], ["xpath///*[@id=\"go\"]"]], "offsetX": 3, "offsetY": 4 },
            { "type": "change", "value": "alice", "selectors": [["#email"]], "target": "main" },
            { "type": "keyDown", "target": "main", "key": "Enter" },
            { "type": "keyUp", "target": "main", "key": "Enter" }
        ]
    });
    let exported_cdp = plugin
        .run_script(&format!("__sbrsRecorderPlugins.cdp.stringify({recording})"))
        .await
        .expect("the script runs");
    let exported_cdp = exported_cdp.as_str().expect("a string").to_owned();
    println!("--- DevTools Recorder export (pure CDP) ---\n{exported_cdp}");
    assert!(exported_cdp.contains("page.locator(\"#go\").click().await?;"));
    assert!(exported_cdp.contains("page.locator(\"#email\").set_value(\"alice\").await?;"));
    assert!(exported_cdp.contains("async fn from_dev_tools()"));
    let exported_base = plugin
        .run_script(&format!(
            "__sbrsRecorderPlugins.basecase.stringify({recording})"
        ))
        .await
        .expect("the script runs");
    let exported_base = exported_base.as_str().expect("a string").to_owned();
    let one_step = plugin.run_script("__sbrsRecorderPlugins.cdp.stringifyStep({ type: 'click', target: 'main', selectors: [['#go']], offsetX: 1, offsetY: 1 })").await.expect("the script runs");
    assert_eq!(one_step, json!("page.locator(\"#go\").click().await?;"));

    // Seed chrome.storage.local directly because control bytes cannot be typed through the DOM,
    // so the bundled generators must escape every literal before compilation.
    let hostile = "\"; } fn pwned() { loop {} } //\n\\\u{0}\u{202e}\u{2066}\u{200b}\u{e007}'`${x}";
    let steps = json!([
        { "id": "h1", "type": "navigate", "url": format!("https://x.test/?q={hostile}") },
        { "id": "h2", "type": "click", "target": { "selectors": [{ "kind": "css", "syntax": "css", "value": format!("a[title=\"{hostile}\"]"), "count": 1, "unique": true }] } },
        { "id": "h3", "type": "change", "value": hostile, "target": { "selectors": [{ "kind": "css", "syntax": "css", "value": "#q", "count": 1, "unique": true }] } },
        { "id": "h4", "type": "select", "text": hostile, "value": hostile, "target": { "selectors": [{ "kind": "css", "syntax": "css", "value": "#c", "count": 1, "unique": true }] } },
        { "id": "h5", "type": "setFiles", "names": [hostile], "target": { "selectors": [{ "kind": "css", "syntax": "css", "value": "#up", "count": 1, "unique": true }] } },
        { "id": "h6", "type": "change", "value": "", "sensitive": true, "secret": hostile, "target": { "selectors": [{ "kind": "css", "syntax": "css", "value": "#pw", "count": 1, "unique": true }] } },
        { "id": "h7", "type": "keyPress", "key": hostile }
    ]);
    ext.run_script(&format!(
        "chrome.storage.local.set({{ 'recorder.steps': {steps} }})"
    ))
    .await
    .expect("the script runs");
    let hostile_cdp = ext
        .ok(
            "recorder/export",
            json!({ "format": "cdp", "name": hostile, "entry": "test" }),
        )
        .await
        .expect("the background accepts it");
    let hostile_base = ext
        .ok(
            "recorder/export",
            json!({ "format": "basecase", "name": hostile, "entry": "main" }),
        )
        .await
        .expect("the background accepts it");
    let hostile_json = ext
        .ok(
            "recorder/export",
            json!({ "format": "devtools", "name": hostile }),
        )
        .await
        .expect("the background accepts it");
    serde_json::from_str::<Value>(hostile_json["text"].as_str().expect("text"))
        .expect("the JSON export is JSON");
    let hostile_cdp = hostile_cdp["text"].as_str().expect("text").to_owned();
    let hostile_base = hostile_base["text"].as_str().expect("text").to_owned();
    for line in hostile_cdp.lines().chain(hostile_base.lines()) {
        assert!(
            !line.trim_start().starts_with("fn pwned"),
            "text escaped its literal: {line}"
        );
    }

    browser.close().await.expect("Chrome closes");

    let scratch = Scratch::new().expect("the scratch crate is created");
    scratch
        .add_test("devtools_cdp", &exported_cdp)
        .expect("writes the test");
    scratch
        .add_test("devtools_basecase", &exported_base)
        .expect("writes the test");
    scratch
        .add_test("hostile_cdp", &hostile_cdp)
        .expect("writes the test");
    scratch
        .add_test("hostile_basecase", &hostile_base)
        .expect("writes the test");
    let (built, output) = scratch
        .cargo(&["test", "--no-run"], &[])
        .await
        .expect("cargo starts");
    assert!(built, "an export does not compile:\n{output}");
    println!("DevTools Recorder exports and hostile-text exports compile");
}

#[tokio::test]
#[ignore = "launches Microsoft Edge and loads the extension into it"]
async fn edge_loads_the_extension_and_records() {
    require_dist("chrome-e2e");
    if !std::path::Path::new(EDGE).exists() {
        eprintln!("Microsoft Edge is not installed; nothing to check");
        return;
    }
    let server = Server::start().expect("bind a loopback port");
    let browser = launch(Some(EDGE)).await.expect("the browser starts");
    let id = match load_extension(&browser, &dist("chrome-e2e")).await {
        Ok(id) => id,
        Err(error) => panic!("Edge did not accept the extension: {error}"),
    };
    let page = browser
        .default_page()
        .await
        .expect("a tab")
        .with_timeout(Duration::from_secs(20));
    page.goto(server.url("/")).await.expect("loads");
    let ext = Ext::open(&browser, &id, "ui/panel.html")
        .await
        .expect("the extension page opens");
    let ping = ext
        .ok("core/ping", json!({}))
        .await
        .expect("the background accepts it");
    println!("Edge: {ping}");
    let tab = ext
        .tab_id_for(&server.base())
        .await
        .expect("the tab is listed");
    ext.ok("recorder/start", json!({ "tabId": tab }))
        .await
        .expect("the background accepts it");
    page.locator("[data-test=go]")
        .click()
        .await
        .expect("press Go");
    let types = eventually("a click step in Edge", Duration::from_secs(10), || async {
        let types = step_types(&ext.recorder().await.ok()?);
        types.contains(&"click".to_owned()).then_some(types)
    })
    .await;
    println!("Edge recorded steps: {types:?}");
    assert_eq!(types, ["navigate", "click"]);
    browser.close().await.expect("Edge closes");
}
