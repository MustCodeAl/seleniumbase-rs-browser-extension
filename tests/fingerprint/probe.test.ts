import { describe, expect, test } from "bun:test";
import { probePage } from "../../src/inspector/probe.ts";
import { toFingerprint } from "../../src/shared/fingerprint/fingerprint.ts";
import { installDom } from "../dom.ts";

// probePage runs in a page; here there is no document, window or screen at all,
// which is the worst case: every probe must fail soft.
describe("probePage", () => {
  test("never throws, whatever the environment lacks", async () => {
    const report = await probePage();
    expect(typeof report.navigator.userAgent).toBe("string");
    expect(report.screen).toBeNull();
    expect(report.webgl).toBeNull();
    expect(report.canvas).toBeNull();
    expect(Array.isArray(report.headless.markers)).toBe(true);
    expect(typeof report.headless.likely).toBe("boolean");
  });

  test("says whether the page is secure and whether navigator.userAgentData exists, so \"off\" is never a guess", async () => {
    const report = await probePage();
    // There is no window here, so it cannot say the page is secure; the navigator it does have shows no userAgentData.
    expect(report.secureContext).toBeNull();
    expect(typeof report.userAgentDataPresent).toBe("boolean");
    expect("client_hints" in toFingerprint(report)).toBe(false);
  });

  test("is one self-contained function (it is serialised as source text)", () => {
    const source = probePage.toString();
    expect(source.startsWith("async function probePage")).toBe(true);
    // Everything it calls is declared inside it: no imports, no module-level helpers.
    expect(source).not.toMatch(/\bimport\b/);
    expect(source).not.toMatch(/\brequire\(/);
  });

  test("its report becomes a Fingerprint-shaped object without nulls", async () => {
    const fingerprint = toFingerprint(await probePage());
    for (const value of Object.values(fingerprint)) {
      expect(value).not.toBeNull();
      expect(value).not.toBeUndefined();
    }
  });

  test("runs userAgentData, permissions, and enumerateDevices concurrently", async () => {
    const delay = <T>(ms: number, value: T): Promise<T> => new Promise((resolve) => setTimeout(() => resolve(value), ms));
    const navDescriptor = Object.getOwnPropertyDescriptor(globalThis, "navigator");
    const mockNav = {
      userAgent: "Mozilla/5.0 Chrome/130.0.0.0",
      language: "en-US",
      languages: ["en-US"],
      platform: "MacIntel",
      vendor: "Google Inc.",
      productSub: "20030107",
      appVersion: "5.0",
      hardwareConcurrency: 8,
      maxTouchPoints: 0,
      cookieEnabled: true,
      doNotTrack: null,
      pdfViewerEnabled: true,
      plugins: [],
      mimeTypes: [],
      userAgentData: {
        brands: [{ brand: "Chromium", version: "130" }],
        mobile: false,
        platform: "macOS",
        getHighEntropyValues: () => delay(45, { architecture: "arm", bitness: "64" }),
      },
      permissions: {
        query: () => delay(45, { state: "prompt" }),
      },
      mediaDevices: {
        enumerateDevices: () => delay(45, [{ kind: "audioinput" }, { kind: "videoinput" }]),
      },
    };
    Object.defineProperty(globalThis, "navigator", { value: mockNav, configurable: true });
    try {
      const started = performance.now();
      const report = await probePage();
      const elapsed = performance.now() - started;
      // 8 sequential 45ms awaits would take >=360ms; concurrent Promise.all finishes near ~45ms.
      expect(elapsed).toBeLessThan(250);
      expect(report.userAgentData?.high?.architecture).toBe("arm");
      expect(report.permissions?.notifications).toBe("prompt");
      expect(report.permissions?.["persistent-storage"]).toBe("prompt");
      expect(report.media).toEqual({ audioinput: 1, audiooutput: 0, videoinput: 1 });
    } finally {
      if (navDescriptor) Object.defineProperty(globalThis, "navigator", navDescriptor);
      else Reflect.deleteProperty(globalThis, "navigator");
    }
  });

  test("bounds scanned scripts to 50, caps inline script text, and reuses window property names", async () => {
    const longInline = "x".repeat(8000);
    const scriptsHtml = [
      `<script src="https://cdn.example.com/app.js"></script>`,
      `<script>${longInline}</script>`,
      ...Array.from({ length: 60 }, (_, i) => `<script src="https://cdn.example.com/s${i}.js"></script>`),
    ].join("");
    const page = installDom(scriptsHtml);
    Reflect.set(page.window, "cdc_test_flag", true);
    try {
      const report = await probePage();
      const scripts = report.antiBot?.pageSignals?.scripts ?? [];
      expect(scripts).toHaveLength(50);
      expect(scripts[0]).toBe("https://cdn.example.com/app.js");
      expect(scripts[1]?.length).toBeLessThanOrEqual(4096);
      expect(report.headless.markers).toContain("automation_globals");
      expect(report.antiBot?.cdpFlags.windowFlags).toContain("cdc_test_flag");
    } finally {
      page.restore();
    }
  });
});
