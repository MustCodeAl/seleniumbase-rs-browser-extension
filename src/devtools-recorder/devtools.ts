// The Chrome DevTools Recorder plugin. The DevTools page loads this script when
// DevTools opens; it registers two export targets with the Recorder panel, which
// then offers "Export as seleniumbase-rs (pure CDP)" and "(BaseCase)". The
// Recorder hands over a recording in the @puppeteer/replay format;
// `fromReplay` reads it and the same generators the popup uses write the Rust.
//
// This is a Chromium feature (Chrome, Edge): Firefox has no Recorder.

import { basecaseStatements } from "../shared/codegen/basecase.ts";
import { cdpStatements } from "../shared/codegen/cdp.ts";
import { generate } from "../shared/codegen/index.ts";
import { fromReplay } from "../shared/codegen/replay.ts";
import { isRecord } from "../shared/guards.ts";
import { type SelectorSyntax, selectorSyntax } from "../shared/selectors.ts";
import type { Step } from "../shared/steps.ts";

const MEDIA_TYPE = "text/x-rust";
const DEFAULT_REPLAY_TIMEOUT_MS = 10_000;
const DEFAULT_POLL_INTERVAL_MS = 50;
const MAX_SLEEP_MS = 30_000;

export interface InspectedExceptionInfo {
  isError?: boolean;
  isException?: boolean;
  value?: unknown;
  description?: string;
}

export interface InspectedWindowLike {
  eval: (
    expression: string,
    callback?: (result: unknown, exceptionInfo?: InspectedExceptionInfo) => void,
  ) => unknown;
}

export interface ReplayOptions {
  win?: InspectedWindowLike | undefined;
  timeoutMs?: number | undefined;
  pollIntervalMs?: number | undefined;
}

/** What the Recorder panel calls on an export plugin: a recording or a step in, Rust out. */
export interface ExportPlugin {
  stringify(recording: unknown): Promise<string>;
  stringifyStep(step: unknown): Promise<string>;
  replay?(recording: unknown, options?: ReplayOptions): Promise<void>;
}

interface SelectorSpec {
  syntax: SelectorSyntax;
  value: string;
}

function stepSelectors(step: Step): SelectorSpec[] {
  if (typeof step.selector === "string" && step.selector.trim() !== "") {
    return [{ syntax: selectorSyntax(step.selector), value: step.selector }];
  }
  const list: SelectorSpec[] = [];
  for (const c of step.target?.selectors ?? []) {
    if (c.syntax !== "aria" && c.unique !== false) {
      list.push({ syntax: c.syntax, value: c.value });
    }
  }
  return list;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function evalInWindow(win: InspectedWindowLike, expression: string): Promise<unknown> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (result: unknown, exc?: InspectedExceptionInfo) => {
      if (settled) return;
      settled = true;
      if (exc && (exc.isError || exc.isException)) {
        reject(new Error(exc.description ?? String(exc.value ?? "Inspected window evaluation failed")));
      } else {
        resolve(result);
      }
    };
    try {
      const fn = win["eval"];
      const ret = fn.call(win, expression, (result: unknown, exc?: InspectedExceptionInfo) => finish(result, exc));
      if (ret !== undefined && !settled) {
        Promise.resolve(ret).then(
          (val) => finish(val),
          (err: unknown) => {
            if (!settled) {
              settled = true;
              reject(err instanceof Error ? err : new Error(String(err)));
            }
          },
        );
      } else if (fn.length < 2 && !settled) {
        queueMicrotask(() => finish(undefined));
      }
    } catch (error) {
      if (!settled) {
        settled = true;
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    }
  });
}

async function pollUntil(
  check: () => Promise<boolean>,
  timeoutMs: number,
  intervalMs: number,
  failureMessage: string,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (true) {
    if (await check()) return;
    if (Date.now() >= deadline) {
      throw new Error(failureMessage);
    }
    await delay(Math.min(intervalMs, Math.max(1, deadline - Date.now())));
  }
}

function findElementExpr(selectors: SelectorSpec[]): string {
  return `((specs) => {
    for (const spec of specs) {
      if (spec.syntax === "css") {
        const el = document.querySelector(spec.value);
        if (el) return el;
      } else if (spec.syntax === "xpath") {
        const res = document.evaluate(spec.value, document, null, XPathResult.FIRST_ORDERED_NODE_TYPE, null);
        if (res.singleNodeValue) return res.singleNodeValue;
      } else if (spec.syntax === "link") {
        const targetText = spec.value.replace(/^[a-z_]+=/, "").replace(/\\s+/g, " ").trim();
        const links = Array.from(document.querySelectorAll("a"));
        const match = links.find((a) => (a.textContent || "").replace(/\\s+/g, " ").trim() === targetText);
        if (match) return match;
      }
    }
    return null;
  })(${JSON.stringify(selectors)})`;
}

function isVisibleExpr(elVar: string): string {
  return `(() => {
    if (!(${elVar} instanceof Element)) return false;
    const style = window.getComputedStyle(${elVar});
    if (style.display === "none" || style.visibility === "hidden" || style.opacity === "0") return false;
    const rect = ${elVar}.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  })()`;
}

async function waitForElement(
  win: InspectedWindowLike,
  step: Step,
  requireVisible: boolean,
  timeoutMs: number,
  intervalMs: number,
): Promise<void> {
  const selectors = stepSelectors(step);
  if (selectors.length === 0) {
    throw new Error(`Replay step "${step.type}" has no usable selector.`);
  }
  const finder = findElementExpr(selectors);
  const expr = requireVisible
    ? `(() => { const el = ${finder}; return el ? ${isVisibleExpr("el")} : false; })()`
    : `Boolean(${finder})`;
  await pollUntil(
    async () => (await evalInWindow(win, expr)) === true,
    timeoutMs,
    intervalMs,
    `Timed out waiting for selector (${selectors[0]?.value ?? "unknown"}) during "${step.type}".`,
  );
}

async function waitForDocumentComplete(
  win: InspectedWindowLike,
  timeoutMs: number,
  intervalMs: number,
): Promise<void> {
  await pollUntil(
    async () => (await evalInWindow(win, 'document.readyState === "complete"')) === true,
    timeoutMs,
    intervalMs,
    "Timed out waiting for document.readyState === 'complete'.",
  );
}

function buildDomActionExpr(step: Step, selectors: SelectorSpec[]): string | null {
  const finder = findElementExpr(selectors);
  switch (step.type) {
    case "click":
      return `(() => {
        const el = ${finder};
        if (!el) return false;
        if (typeof el.scrollIntoView === "function") el.scrollIntoView({ behavior: "auto", block: "center" });
        el.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0 }));
        el.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, cancelable: true, button: 0 }));
        if (typeof el.click === "function") el.click();
        else el.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
        return true;
      })()`;
    case "doubleClick":
      return `(() => {
        const el = ${finder};
        if (!el) return false;
        if (typeof el.scrollIntoView === "function") el.scrollIntoView({ behavior: "auto", block: "center" });
        el.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0, detail: 1 }));
        el.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, cancelable: true, button: 0, detail: 1 }));
        if (typeof el.click === "function") el.click();
        el.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0, detail: 2 }));
        el.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, cancelable: true, button: 0, detail: 2 }));
        el.dispatchEvent(new MouseEvent("dblclick", { bubbles: true, cancelable: true, button: 0, detail: 2 }));
        return true;
      })()`;
    case "rightClick":
      return `(() => {
        const el = ${finder};
        if (!el) return false;
        if (typeof el.scrollIntoView === "function") el.scrollIntoView({ behavior: "auto", block: "center" });
        el.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 2 }));
        el.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, cancelable: true, button: 2 }));
        el.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2 }));
        return true;
      })()`;
    case "hover":
      return `(() => {
        const el = ${finder};
        if (!el) return false;
        if (typeof el.scrollIntoView === "function") el.scrollIntoView({ behavior: "auto", block: "center" });
        el.dispatchEvent(new MouseEvent("mouseover", { bubbles: true, cancelable: true }));
        el.dispatchEvent(new MouseEvent("mouseenter", { bubbles: false, cancelable: true }));
        el.dispatchEvent(new MouseEvent("mousemove", { bubbles: true, cancelable: true }));
        return true;
      })()`;
    case "scrollIntoView":
      return `(() => {
        const el = ${finder};
        if (!el) return false;
        if (typeof el.scrollIntoView === "function") el.scrollIntoView({ behavior: "auto", block: "center" });
        return true;
      })()`;
    case "setValue":
    case "change": {
      const val = String(step.value ?? "");
      return `(() => {
        const el = ${finder};
        if (!el) return false;
        if (typeof el.focus === "function") el.focus();
        const proto = el instanceof HTMLTextAreaElement
          ? HTMLTextAreaElement.prototype
          : el instanceof HTMLInputElement
            ? HTMLInputElement.prototype
            : null;
        const setter = proto ? Object.getOwnPropertyDescriptor(proto, "value")?.set : undefined;
        if (setter) setter.call(el, ${JSON.stringify(val)});
        else el.value = ${JSON.stringify(val)};
        el.dispatchEvent(new Event("input", { bubbles: true }));
        el.dispatchEvent(new Event("change", { bubbles: true }));
        return true;
      })()`;
    }
    case "select":
      return `(() => {
        const el = ${finder};
        if (!(el instanceof HTMLSelectElement)) return false;
        const opts = Array.from(el.options);
        const textWanted = ${JSON.stringify(step.text ?? "")};
        const valueWanted = ${JSON.stringify(step.value ?? "")};
        const idxWanted = ${typeof step.index === "number" && Number.isFinite(step.index) ? Math.trunc(step.index) : -1};
        let targetOpt = null;
        if (textWanted) targetOpt = opts.find((o) => o.text.trim() === textWanted.trim()) || null;
        if (!targetOpt && valueWanted) targetOpt = opts.find((o) => o.value === valueWanted) || null;
        if (!targetOpt && idxWanted >= 0 && idxWanted < opts.length) targetOpt = opts[idxWanted] || null;
        if (!targetOpt) return false;
        el.value = targetOpt.value;
        el.dispatchEvent(new Event("input", { bubbles: true }));
        el.dispatchEvent(new Event("change", { bubbles: true }));
        return true;
      })()`;
    case "check":
    case "uncheck": {
      const desired = step.type === "check";
      return `(() => {
        const el = ${finder};
        if (!(el instanceof HTMLInputElement)) return false;
        if (el.checked !== ${JSON.stringify(desired)}) {
          if (typeof el.click === "function") el.click();
          if (el.checked !== ${JSON.stringify(desired)}) {
            el.checked = ${JSON.stringify(desired)};
            el.dispatchEvent(new Event("input", { bubbles: true }));
            el.dispatchEvent(new Event("change", { bubbles: true }));
          }
        }
        return true;
      })()`;
    }
    default:
      return null;
  }
}

/** Replay parsed `Step` items inside an inspected window using DOM polling instead of blind delays. */
export async function replaySteps(steps: readonly Step[], options: ReplayOptions = {}): Promise<void> {
  const win = options.win ?? (globalThis.chrome?.devtools?.inspectedWindow as InspectedWindowLike | undefined);
  if (!win) {
    throw new Error("Chrome DevTools inspectedWindow is unavailable for replay.");
  }
  const timeoutMs = options.timeoutMs ?? DEFAULT_REPLAY_TIMEOUT_MS;
  const intervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;

  for (const s of steps) {
    const stepKind = s.type as string;
    switch (stepKind) {
      case "navigate": {
        if (typeof s.url === "string" && s.url !== "") {
          await evalInWindow(win, `window.location.href = ${JSON.stringify(s.url)}`);
          await delay(intervalMs);
          await waitForDocumentComplete(win, timeoutMs, intervalMs);
        }
        break;
      }
      case "waitForLoad":
        await waitForDocumentComplete(win, timeoutMs, intervalMs);
        break;
      case "waitFor":
        await waitForElement(win, s, s.visible !== false, timeoutMs, intervalMs);
        break;
      case "assertElement":
      case "assertVisible":
        await waitForElement(win, s, true, timeoutMs, intervalMs);
        break;
      case "assertText":
      case "assertExactText": {
        const selectors = stepSelectors(s);
        if (selectors.length === 0) throw new Error(`Replay step "${stepKind}" has no selector.`);
        const expected = String(s.text ?? "");
        const exact = stepKind === "assertExactText";
        const finder = findElementExpr(selectors);
        await pollUntil(
          async () =>
            (await evalInWindow(
              win,
              `(() => {
                const el = ${finder};
                if (!el) return false;
                const actual = (el.innerText ?? el.textContent ?? "").trim();
                const expected = ${JSON.stringify(expected.trim())};
                return ${exact ? "actual === expected" : "actual.includes(expected)"};
              })()`,
            )) === true,
          timeoutMs,
          intervalMs,
          `Assertion failed: expected ${exact ? "exact " : ""}text ${JSON.stringify(expected)} on ${selectors[0]?.value ?? "element"}.`,
        );
        break;
      }
      case "assertTitle": {
        const expected = String(s.text ?? "");
        await pollUntil(
          async () =>
            (await evalInWindow(
              win,
              `document.title.includes(${JSON.stringify(expected)})`,
            )) === true,
          timeoutMs,
          intervalMs,
          `Assertion failed: expected page title to include ${JSON.stringify(expected)}.`,
        );
        break;
      }
      case "assertUrl": {
        const expected = String(s.url ?? "");
        await pollUntil(
          async () =>
            (await evalInWindow(
              win,
              `window.location.href.includes(${JSON.stringify(expected)})`,
            )) === true,
          timeoutMs,
          intervalMs,
          `Assertion failed: expected URL to include ${JSON.stringify(expected)}.`,
        );
        break;
      }
      case "click":
      case "doubleClick":
      case "rightClick":
      case "hover":
      case "scrollIntoView":
      case "setValue":
      case "change":
      case "select":
      case "check":
      case "uncheck": {
        await waitForElement(win, s, false, timeoutMs, intervalMs);
        const expr = buildDomActionExpr(s, stepSelectors(s));
        if (expr) {
          const ok = await evalInWindow(win, expr);
          if (ok !== true) {
            throw new Error(`Replay action "${stepKind}" could not apply to target element.`);
          }
        }
        break;
      }
      case "keyPress": {
        const selectors = stepSelectors(s);
        if (selectors.length > 0) {
          await waitForElement(win, s, false, timeoutMs, intervalMs);
        }
        const key = String(s.key ?? "");
        const targetExpr = selectors.length > 0 ? findElementExpr(selectors) : "(document.activeElement || document.body)";
        await evalInWindow(
          win,
          `(() => {
            const el = ${targetExpr};
            if (!el) return false;
            if (typeof el.focus === "function") el.focus();
            const opts = { key: ${JSON.stringify(key)}, bubbles: true, cancelable: true };
            el.dispatchEvent(new KeyboardEvent("keydown", opts));
            el.dispatchEvent(new KeyboardEvent("keypress", opts));
            el.dispatchEvent(new KeyboardEvent("keyup", opts));
            return true;
          })()`,
        );
        break;
      }
      case "scroll": {
        const x = typeof s.x === "number" && Number.isFinite(s.x) ? Math.trunc(s.x) : 0;
        const y = typeof s.y === "number" && Number.isFinite(s.y) ? Math.trunc(s.y) : 0;
        await evalInWindow(win, `window.scrollTo(${x}, ${y})`);
        break;
      }
      case "viewport": {
        const w = typeof s.width === "number" && Number.isFinite(s.width) ? Math.trunc(s.width) : 0;
        const h = typeof s.height === "number" && Number.isFinite(s.height) ? Math.trunc(s.height) : 0;
        if (w > 0 && h > 0) {
          await evalInWindow(win, `if (typeof window.resizeTo === "function") window.resizeTo(${w}, ${h})`);
        }
        break;
      }
      case "sleep": {
        const ms = typeof s.durationMs === "number" && Number.isFinite(s.durationMs) ? Math.trunc(s.durationMs) : 0;
        if (ms > 0) await delay(Math.min(ms, MAX_SLEEP_MS));
        break;
      }
      case "screenshot":
        await waitForDocumentComplete(win, timeoutMs, intervalMs);
        break;
      case "evaluate":
      case "eval":
        if (typeof s.value === "string" && s.value.trim() !== "") {
          await evalInWindow(win, s.value);
        }
        break;
      case "setFiles":
      case "unsupported":
        break;
      default:
        break;
    }

    if (s.navigates === true && stepKind !== "navigate") {
      await delay(intervalMs);
      await waitForDocumentComplete(win, timeoutMs, intervalMs);
    }
  }
}

function makePlugin(format: "cdp" | "basecase"): ExportPlugin {
  const statements = format === "cdp" ? cdpStatements : basecaseStatements;
  return {
    /** The whole recording, as a test. */
    stringify(recording) {
      const name = isRecord(recording) && typeof recording.title === "string" ? recording.title : "recorded_test";
      return Promise.resolve(generate(format, fromReplay(recording), { name, entry: "test" }).text);
    },
    /** One step, as the statements it becomes. */
    stringifyStep(step) {
      return Promise.resolve(
        fromReplay({ steps: [step] })
          .flatMap((s) => statements(s).lines)
          .join("\n"),
      );
    },
    /** Replay the recording directly inside Chrome using DOM/event polling. */
    async replay(recording, options) {
      const steps = fromReplay(recording);
      await replaySteps(steps, options);
    },
  };
}

export const plugins: Record<"cdp" | "basecase", ExportPlugin> = {
  cdp: makePlugin("cdp"),
  basecase: makePlugin("basecase"),
};

// Reachable from a page that loads this script outside DevTools (a test does).
globalThis.__sbrsRecorderPlugins = plugins;

const recorder = globalThis.chrome?.devtools?.recorder;
if (recorder && typeof recorder.registerRecorderExtensionPlugin === "function") {
  recorder.registerRecorderExtensionPlugin(plugins.cdp, "seleniumbase-rs (pure CDP)", MEDIA_TYPE);
  recorder.registerRecorderExtensionPlugin(plugins.basecase, "seleniumbase-rs (BaseCase)", MEDIA_TYPE);
}
