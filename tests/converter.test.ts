import { beforeAll, describe, expect, test } from "bun:test";
import { handleConvertMessage } from "../src/converter/handler.ts";
import { convertScript, detectFormat } from "../src/shared/converter/index.ts";
import { MSG, type Message, PROTOCOL_VERSION, type Replies } from "../src/shared/protocol.ts";
import { type ViewContext, views } from "../src/ui/registry.ts";
import { installDom } from "./dom.ts";
import { must } from "./support.ts";

describe("format auto-detection", () => {
  test("detects Selenium IDE, Playwright, Puppeteer, Chrome Recorder JSON, and Python SeleniumBase", () => {
    expect(detectFormat('{"id":"1","version":"2.0","tests":[{"commands":[]}]}')).toBe("selenium-ide");
    expect(detectFormat('{"title":"Flow","steps":[{"type":"navigate","url":"https://a.test"}]}')).toBe("puppeteer");
    expect(detectFormat(`import { test, expect } from '@playwright/test';\nawait page.getByRole('button', { name: 'Save' }).click();`)).toBe("playwright");
    expect(detectFormat(`const puppeteer = require('puppeteer');\nawait page.goto('https://a.test');\nawait page.keyboard.press('Enter');`)).toBe("puppeteer");
    expect(detectFormat(`from seleniumbase import BaseCase\nclass MyTest(BaseCase):\n    def test_login(self):\n        self.open("https://a.test")`)).toBe("python-sb");
  });
});

describe("Selenium IDE (.side) converter", () => {
  const sideJson = JSON.stringify({
    id: "proj-1",
    version: "2.0",
    name: "Login Suite",
    url: "https://shop.test",
    tests: [
      {
        id: "t1",
        name: "Sign In",
        commands: [
          { command: "open", target: "/login", value: "" },
          { command: "setWindowSize", target: "1280x800", value: "" },
          { command: "type", target: "id=email", value: "alice@shop.test" },
          { command: "type", target: "name=password", value: "secret" },
          { command: "select", target: "css=select.role", value: "label=Admin" },
          { command: "check", target: "id=remember", value: "" },
          { command: "uncheck", target: "id=newsletter", value: "" },
          { command: "mouseOver", target: "linkText=Help", value: "" },
          { command: "doubleClick", target: "xpath=//button[@id='badge']", value: "" },
          { command: "click", target: "css=button[type='submit']", value: "" },
          { command: "sendKeys", target: "id=email", value: "${KEY_ENTER}" },
          { command: "waitForElementVisible", target: "id=welcome", value: "" },
          { command: "assertElementPresent", target: "id=welcome", value: "" },
          { command: "assertText", target: "id=welcome", value: "Welcome Alice" },
          { command: "verifyText", target: "css=.banner", value: "Signed in" },
          { command: "assertTitle", target: "Dashboard", value: "" },
          { command: "pause", target: "500", value: "" },
          { command: "runScript", target: "window.scrollTo(0, 10)", value: "" },
          { command: "storeWindowHandle", target: "root", value: "" },
        ],
      },
    ],
  });

  test("converts .side commands and targets into BaseCase, CDP, and Replay outputs with warnings", () => {
    const basecase = convertScript(sideJson, { format: "auto", target: "basecase" });
    expect(basecase.detectedFormat).toBe("selenium-ide");
    expect(basecase.warnings).toHaveLength(1);
    expect(basecase.warnings[0]).toContain("storeWindowHandle");
    expect(basecase.output.filename).toBe("login_suite.rs");
    expect(basecase.output.text).toContain('sb.open("https://shop.test/login").await?;');
    expect(basecase.output.text).toContain("sb.set_window_size(1280, 800).await?;");
    expect(basecase.output.text).toContain('sb.type_text("#email", "alice@shop.test").await?;');
    expect(basecase.output.text).toContain('sb.type_text("[name=\\"password\\"]", "secret").await?;');
    expect(basecase.output.text).toContain('sb.select_option_by_text("select.role", "Admin").await?;');
    expect(basecase.output.text).toContain('sb.check_if_unchecked("#remember").await?;');
    expect(basecase.output.text).toContain('sb.uncheck_if_checked("#newsletter").await?;');
    expect(basecase.output.text).toContain('sb.hover("link=Help").await?;');
    expect(basecase.output.text).toContain('sb.double_click("//button[@id=\'badge\']").await?;');
    expect(basecase.output.text).toContain('sb.assert_text("Welcome Alice", "#welcome").await?;');
    expect(basecase.output.text).toContain('sb.assert_title("Dashboard").await?;');
    expect(basecase.output.text).toContain("sb.sleep(0.5).await;");
    expect(basecase.output.text).toContain('sb.execute_script("window.scrollTo(0, 10)").await?;');

    const cdp = convertScript(sideJson, { format: "selenium-ide", target: "cdp" });
    expect(cdp.output.text).toContain('page.goto("https://shop.test/login").await?;');
    expect(cdp.output.text).toContain('page.locator("#welcome").expect().to_contain_text("Welcome Alice").await?;');
    expect(cdp.output.text).toContain('page.expect().to_have_title("Dashboard").await?;');
    expect(cdp.output.text).toContain("tokio::time::sleep(std::time::Duration::from_millis(500)).await;");

    const replay = convertScript(sideJson, { format: "selenium-ide", target: "replay" });
    const parsedReplay = JSON.parse(replay.output.text) as { title: string; steps: unknown[] };
    expect(parsedReplay.title).toBe("Login Suite");
    expect(parsedReplay.steps.length).toBeGreaterThan(5);
  });
});

describe("Playwright (JS/TS) converter", () => {
  const pwScript = `
import { test, expect } from '@playwright/test';

test('checkout flow', async ({ page }) => {
  await page.goto('https://shop.test/cart');
  const email = page.getByLabel('Email');
  await email.fill('bob@shop.test');
  await page.getByPlaceholder('Promo code').type('SAVE10');
  await page.getByTestId('apply-btn').click();
  await page.getByRole('button', { name: 'Continue' }).hover();
  await page.getByText('Express').dblclick();
  await page.check('#terms');
  await page.uncheck('#marketing');
  await page.selectOption('#country', { label: 'Canada' });
  await page.press('#promo', 'Enter');
  await page.locator('#summary').waitFor({ state: 'visible' });
  await page.waitForSelector('#total');
  await page.waitForTimeout(250);
  await expect(page.locator('#status')).toContainText('Ready');
  await expect(page.locator('#badge')).toHaveText('OK');
  await expect(page.locator('#summary')).toBeVisible();
  await expect(page).toHaveURL('https://shop.test/cart');
  await expect(page).toHaveTitle('Cart');
  await page.screenshot({ path: 'cart.png' });
  await page.route('**/*', (r) => r.continue());
});
`;

  test("converts Playwright locators, actions, expectations, waits, and warns on page.route", () => {
    const res = convertScript(pwScript, { target: "cdp" });
    expect(res.detectedFormat).toBe("playwright");
    expect(res.title).toBe("checkout flow");
    expect(res.warnings).toHaveLength(1);
    expect(res.warnings[0]).toContain("page.route");
    expect(res.output.text).toContain('page.goto("https://shop.test/cart").await?;');
    expect(res.output.text).toContain('[placeholder=\\"Promo code\\"]');
    expect(res.output.text).toContain('[data-testid=\\"apply-btn\\"]');
    expect(res.output.text).toContain('page.locator("#terms").check().await?;');
    expect(res.output.text).toContain('page.locator("#marketing").uncheck().await?;');
    expect(res.output.text).toContain('SelectBy::Text("Canada")');
    expect(res.output.text).toContain("press(Key::Enter)");
    expect(res.output.text).toContain("State::Visible");
    expect(res.output.text).toContain("Duration::from_millis(250)");
    expect(res.output.text).toContain('expect().to_contain_text("Ready")');
    expect(res.output.text).toContain('expect().to_have_text("OK")');
    expect(res.output.text).toContain("expect().to_be_visible()");
    expect(res.output.text).toContain('page.expect().to_have_url("https://shop.test/cart")');
    expect(res.output.text).toContain('page.expect().to_have_title("Cart")');
    expect(res.output.text).toContain('std::fs::write("cart.png", page.screenshot().await?)?;');
  });
});

describe("Puppeteer and Chrome DevTools Recorder JSON converter", () => {
  const pupScript = `
const puppeteer = require('puppeteer');
(async () => {
  const browser = await puppeteer.launch();
  const page = await browser.newPage();
  await page.goto('https://example.org');
  await page.type('#search', 'rust');
  await page.keyboard.press('Enter');
  await Promise.all([page.waitForNavigation(), page.click('a.result')]);
  await page.select('#sort', 'newest');
  await page.hover('.card');
  await page.waitForSelector('.loaded', { visible: true });
  await page.screenshot({ path: 'result.png' });
  await page.setRequestInterception(true);
  await browser.close();
})();
`;

  test("converts Puppeteer JS and warns on unsupported APIs", () => {
    const res = convertScript(pupScript, { target: "basecase" });
    expect(res.detectedFormat).toBe("puppeteer");
    expect(res.warnings).toHaveLength(1);
    expect(res.warnings[0]).toContain("setRequestInterception");
    expect(res.output.text).toContain('sb.open("https://example.org").await?;');
    expect(res.output.text).toContain('sb.type_text("#search", "rust").await?;');
    expect(res.output.text).toContain('sb.send_keys("body", "\\u{e007}").await?;');
    expect(res.output.text).toContain("sb.wait_for_ready_state_complete().await?;");
    expect(res.output.text).toContain('sb.click("a.result").await?;');
    expect(res.output.text).toContain('sb.select_option_by_value("#sort", "newest").await?;');
    expect(res.output.text).toContain('sb.hover(".card").await?;');
    expect(res.output.text).toContain('sb.wait_for_element_visible(".loaded", 10).await?;');
    expect(res.output.text).toContain('sb.save_screenshot("result.png").await?;');
  });

  test("converts Chrome DevTools Recorder JSON cleanly", () => {
    const recording = JSON.stringify({
      title: "Recorder Flow",
      steps: [
        { type: "setViewport", width: 1440, height: 900, isMobile: false },
        { type: "navigate", url: "https://example.com/" },
        { type: "click", target: "main", selectors: [["#start"]] },
        { type: "change", target: "main", selectors: [["#name"]], value: "Ada" },
        { type: "keyDown", target: "main", key: "Enter" },
        { type: "waitForElement", target: "main", selectors: [["#done"]], visible: true },
        { type: "click", target: "main", frame: [0], selectors: [["#nested"]] },
      ],
    });
    const res = convertScript(recording, { format: "auto", target: "cdp" });
    expect(res.detectedFormat).toBe("puppeteer");
    expect(res.warnings).toHaveLength(1);
    expect(res.warnings[0]).toContain("frame");
    expect(res.output.text).toContain("page.window().set_bounds(0, 0, 1440, 900).await?;");
    expect(res.output.text).toContain('page.locator("#start").click().await?;');
    expect(res.output.text).toContain('page.locator("#name").set_value("Ada").await?;');
  });
});

describe("Python SeleniumBase converter", () => {
  const pyScript = `
from seleniumbase import BaseCase

class ShopTests(BaseCase):
    def test_shop_flow(self):
        self.open("https://shop.test")
        self.type("#q", "keyboard")
        self.press_keys("#q", Keys.ENTER)
        self.select_option_by_text("#cat", "Peripherals")
        self.hover(".menu")
        self.double_click(".item")
        self.wait_for_element("#results")
        self.assert_text("Found", "#results")
        self.assert_exact_text("1 result", "#count")
        self.assert_element("#checkout")
        self.assert_title("Shop Results")
        self.sleep(1.5)
        self.save_screenshot("shop.png")
        sb.cdp.click("#cdp-btn")
        sb.cdp.assert_text("Done", "#cdp-status")
        self.ad_block()
`;

  test("converts BaseCase and sb.cdp calls across all 3 output targets", () => {
    const basecase = convertScript(pyScript, { format: "auto", target: "basecase" });
    expect(basecase.detectedFormat).toBe("python-sb");
    expect(basecase.title).toBe("test_shop_flow");
    expect(basecase.warnings).toHaveLength(1);
    expect(basecase.warnings[0]).toContain("ad_block");
    expect(basecase.output.text).toContain('sb.open("https://shop.test").await?;');
    expect(basecase.output.text).toContain('sb.type_text("#q", "keyboard").await?;');
    expect(basecase.output.text).toContain('sb.send_keys("#q", "\\u{e007}").await?;');
    expect(basecase.output.text).toContain('sb.select_option_by_text("#cat", "Peripherals").await?;');
    expect(basecase.output.text).toContain('sb.hover(".menu").await?;');
    expect(basecase.output.text).toContain('sb.double_click(".item").await?;');
    expect(basecase.output.text).toContain('sb.wait_for_element_visible("#results", 10).await?;');
    expect(basecase.output.text).toContain('sb.assert_text("Found", "#results").await?;');
    expect(basecase.output.text).toContain('sb.assert_exact_text("1 result", "#count").await?;');
    expect(basecase.output.text).toContain('sb.assert_element("#checkout").await?;');
    expect(basecase.output.text).toContain('sb.assert_title("Shop Results").await?;');
    expect(basecase.output.text).toContain("sb.sleep(1.5).await;");
    expect(basecase.output.text).toContain('sb.save_screenshot("shop.png").await?;');
    expect(basecase.output.text).toContain('sb.click("#cdp-btn").await?;');
    expect(basecase.output.text).toContain('sb.assert_text("Done", "#cdp-status").await?;');

    const cdp = convertScript(pyScript, { format: "python-sb", target: "cdp" });
    expect(cdp.output.text).toContain("Duration::from_millis(1500)");
    expect(cdp.output.text).toContain('page.locator("#cdp-btn").click().await?;');

    const replay = convertScript(pyScript, { format: "python-sb", target: "replay" });
    const parsed = JSON.parse(replay.output.text) as { steps: { type: string }[] };
    expect(parsed.steps.some((s) => s.type === "navigate")).toBe(true);
    expect(parsed.steps.some((s) => s.type === "click")).toBe(true);
  });

  test("escapes hostile characters safely via rustStr", () => {
    const hostile = 'self.open("https://a.test/?q=\\"; evil(); //")';
    const res = convertScript(hostile, { format: "python-sb", target: "cdp" });
    for (const line of res.output.text.split("\n")) {
      expect(line.trimStart().startsWith("evil()")).toBe(false);
    }
  });
});

describe("converter background handler and panel view", () => {
  beforeAll(async () => {
    await import("../src/converter/view.ts");
  });

  test("handles converter/convert background message", () => {
    const msg: Message = {
      v: PROTOCOL_VERSION,
      type: MSG.CONVERTER_CONVERT,
      source: `self.open("https://example.com")\nself.click("#go")`,
      format: "auto",
      target: "cdp",
    };
    const reply = handleConvertMessage(msg);
    expect(reply.detectedFormat).toBe("python-sb");
    expect(reply.output.text).toContain('page.locator("#go").click().await?;');
  });

  test("Convert view converts pasted script, displays warnings, and clears", () => {
    const page = installDom("");
    try {
      const view = must(views.find((v) => v.id === "convert"), "convert view");
      const root = page.document.createElement("section");
      page.document.body.append(root);
      const ctx: ViewContext = {
        call: async <K extends keyof Replies>(_type: K): Promise<Replies[K]> => {
          throw new Error("unused");
        },
        activeTab: async () => ({ id: 1 }) as chrome.tabs.Tab,
        notify: () => undefined,
        params: new URLSearchParams(),
        onChange: () => undefined,
      };
      view.render(root, ctx);

      const convertBtn = must(
        Array.from(root.querySelectorAll("button")).find((b) => b.textContent === "Convert"),
        "Convert button",
      );
      convertBtn.click();
      expect(root.querySelector(".problems")?.textContent).toContain("Paste a test script");

      const textarea = must(root.querySelector("#conv-source") as HTMLTextAreaElement | null, "textarea");
      textarea.value = `await page.goto("https://example.com");\nawait page.click("#btn");\nawait page.unknownThing();`;
      textarea.dispatchEvent(new Event("input"));

      must(
        Array.from(root.querySelectorAll("button")).find((b) => b.textContent === "Convert"),
        "Convert button",
      ).click();

      expect(root.querySelector('[role="status"]')?.textContent).toContain("Playwright");
      expect(root.querySelector(".problems")?.textContent).toContain("unknownThing");
      expect(root.querySelector("pre code")?.textContent).toContain('sb.click("#btn").await?;');

      must(
        Array.from(root.querySelectorAll("button")).find((b) => b.textContent === "Clear"),
        "Clear button",
      ).click();
      expect(root.querySelector(".empty")?.textContent).toContain("Paste a script");
    } finally {
      page.restore();
    }
  });
});
