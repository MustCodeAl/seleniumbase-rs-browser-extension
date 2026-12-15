import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { MSG, PROTOCOL_VERSION, type Message, type RecorderSnapshot, type Replies } from "../src/shared/protocol.ts";
import { createStreamEvent, type StreamEvent } from "../src/shared/streamer.ts";
import { type ViewContext, views } from "../src/ui/registry.ts";
import { installDom } from "./dom.ts";
import { must } from "./support.ts";

type MessageListener = (
  message: unknown,
  sender: chrome.runtime.MessageSender,
  sendResponse: (response?: unknown) => void,
) => boolean | void;
type TabUpdatedListener = (tabId: number, changeInfo: chrome.tabs.OnUpdatedInfo, tab: chrome.tabs.Tab) => void;
type TabRemovedListener = (tabId: number, removeInfo: chrome.tabs.OnRemovedInfo) => void;

interface StorageAreaStats {
  data: Map<string, unknown>;
  getCalls: (string | string[] | Record<string, unknown> | null | undefined)[];
  setCalls: Record<string, unknown>[];
  removeCalls: (string | string[])[];
  area: chrome.storage.StorageArea;
  resetCounts(): void;
}

function createFakeStorageArea(): StorageAreaStats {
  const data = new Map<string, unknown>();
  const getCalls: (string | string[] | Record<string, unknown> | null | undefined)[] = [];
  const setCalls: Record<string, unknown>[] = [];
  const removeCalls: (string | string[])[] = [];

  const area = {
    async get(keys?: string | string[] | Record<string, unknown> | null) {
      getCalls.push(keys);
      const out: Record<string, unknown> = {};
      if (typeof keys === "string") {
        if (data.has(keys)) out[keys] = data.get(keys);
      } else if (Array.isArray(keys)) {
        for (const k of keys) {
          if (data.has(k)) out[k] = data.get(k);
        }
      } else if (keys && typeof keys === "object") {
        for (const [k, fallback] of Object.entries(keys)) {
          out[k] = data.has(k) ? data.get(k) : fallback;
        }
      } else {
        for (const [k, v] of data.entries()) out[k] = v;
      }
      return out;
    },
    async set(items: Record<string, unknown>) {
      setCalls.push(items);
      for (const [k, v] of Object.entries(items)) data.set(k, v);
    },
    async remove(keys: string | string[]) {
      removeCalls.push(keys);
      for (const k of Array.isArray(keys) ? keys : [keys]) data.delete(k);
    },
  } as unknown as chrome.storage.StorageArea;

  return {
    data,
    getCalls,
    setCalls,
    removeCalls,
    area,
    resetCounts() {
      getCalls.length = 0;
      setCalls.length = 0;
      removeCalls.length = 0;
    },
  };
}

const settle = async (ticks = 6): Promise<void> => {
  for (let i = 0; i < ticks; i++) await new Promise((resolve) => setTimeout(resolve, 0));
};

describe("extension runtime performance optimizations", () => {
  const hadChrome = "chrome" in globalThis;
  const prevChrome = Reflect.get(globalThis, "chrome") as unknown;

  const localStore = createFakeStorageArea();
  const sessionStore = createFakeStorageArea();
  const runtimeListeners: MessageListener[] = [];
  const tabUpdatedListeners: TabUpdatedListener[] = [];
  const tabRemovedListeners: TabRemovedListener[] = [];
  const sentMessages: unknown[] = [];
  const executedScripts: chrome.scripting.ScriptInjection<unknown[], unknown>[] = [];

  function dispatchRuntimeMessage(
    msg: Message,
    senderUrl = "chrome-extension://test-ext/ui/panel.html",
    tabId?: number,
  ): Promise<Record<string, unknown>> {
    return new Promise((resolve, reject) => {
      const sender: chrome.runtime.MessageSender = {
        url: senderUrl,
        frameId: 0,
        ...(tabId !== undefined ? { tab: { id: tabId } as chrome.tabs.Tab } : {}),
      };
      let answered = false;
      for (const listener of runtimeListeners) {
        const keepOpen = listener(msg, sender, (reply) => {
          answered = true;
          resolve((reply ?? {}) as Record<string, unknown>);
        });
        if (keepOpen === true || answered) return;
      }
      reject(new Error(`No listener handled ${msg.type}`));
    });
  }

  beforeAll(async () => {
    const fakeChrome = {
      storage: {
        local: localStore.area,
        session: sessionStore.area,
      },
      runtime: {
        getURL: (path: string) => `chrome-extension://test-ext/${path}`,
        onMessage: {
          addListener: (fn: MessageListener) => {
            runtimeListeners.push(fn);
          },
        },
        sendMessage: async (msg: unknown) => {
          sentMessages.push(msg);
          for (const listener of runtimeListeners) {
            listener(msg, { url: "chrome-extension://test-ext/background.js" }, () => undefined);
          }
          return { ok: true };
        },
      },
      tabs: {
        get: async (tabId: number) => ({ id: tabId, url: "https://example.com/start", title: "Example" }),
        sendMessage: async () => ({ ok: true }),
        onUpdated: {
          addListener: (fn: TabUpdatedListener) => {
            tabUpdatedListeners.push(fn);
          },
        },
        onRemoved: {
          addListener: (fn: TabRemovedListener) => {
            tabRemovedListeners.push(fn);
          },
        },
      },
      scripting: {
        executeScript: async (injection: chrome.scripting.ScriptInjection<unknown[], unknown>) => {
          executedScripts.push(injection);
          return [{ result: undefined }];
        },
      },
      permissions: {
        contains: async () => true,
        request: async () => true,
      },
    };
    Reflect.set(globalThis, "chrome", fakeChrome);

    const { installRouter } = await import("../src/background/router.ts");
    installRouter();
    await import("../src/recorder/background.ts");
    await import("../src/inspector/background.ts");
    await import("../src/ui/views/record.ts");
    await import("../src/ui/views/stream.ts");
  });

  afterAll(() => {
    if (hadChrome) Reflect.set(globalThis, "chrome", prevChrome);
    else Reflect.deleteProperty(globalThis, "chrome");
  });

  test("recorder background checks only session K_ACTIVE before hydration, batches local.get, and caches writes", async () => {
    localStore.resetCounts();
    sessionStore.resetCounts();

    // Cold SW: tabs.onUpdated and tabs.onRemoved must NOT read storage.local (K_STEPS).
    for (const fn of tabUpdatedListeners) fn(10, { status: "complete" }, { id: 10 } as chrome.tabs.Tab);
    for (const fn of tabRemovedListeners) fn(10, { windowId: 1, isWindowClosing: false });
    await settle();
    expect(localStore.getCalls).toHaveLength(0);
    expect(sessionStore.getCalls).toEqual(["recorder.active", "recorder.active"]);

    // First RECORDER_STATE hydrates cache via ONE batched local.get + ONE session.get.
    localStore.resetCounts();
    sessionStore.resetCounts();
    const state1 = await dispatchRuntimeMessage({ v: PROTOCOL_VERSION, type: MSG.RECORDER_STATE });
    expect(state1.ok).toBe(true);
    expect(state1.active).toBe(false);
    expect(localStore.getCalls).toEqual([["recorder.steps", "recorder.settings", "recorder.meta"]]);
    expect(sessionStore.getCalls).toEqual(["recorder.active"]);

    // Hydrated inactive fast-bail: tabs.onUpdated / tabs.onRemoved do ZERO storage reads.
    localStore.resetCounts();
    sessionStore.resetCounts();
    for (const fn of tabUpdatedListeners) fn(10, { status: "loading" }, { id: 10 } as chrome.tabs.Tab);
    for (const fn of tabRemovedListeners) fn(10, { windowId: 1, isWindowClosing: false });
    await settle();
    expect(localStore.getCalls).toHaveLength(0);
    expect(sessionStore.getCalls).toHaveLength(0);

    // Subsequent RECORDER_STATE + mutations serve from in-memory cache with ZERO storage reads.
    const started = await dispatchRuntimeMessage({ v: PROTOCOL_VERSION, type: MSG.RECORDER_START, tabId: 42, append: false });
    expect(started.ok).toBe(true);
    expect(started.active).toBe(true);
    expect(Array.isArray(started.steps) && started.steps.length).toBe(1);

    const added = await dispatchRuntimeMessage(
      { v: PROTOCOL_VERSION, type: MSG.RECORDER_STEP, step: { type: "click", selector: "#go" } },
      "https://example.com/start",
      42,
    );
    expect(added.accepted).toBe(true);

    const stopped = await dispatchRuntimeMessage({ v: PROTOCOL_VERSION, type: MSG.RECORDER_STOP });
    expect(stopped.ok).toBe(true);
    expect(stopped.active).toBe(false);
    expect(Array.isArray(stopped.steps) && stopped.steps.length).toBe(2);

    // Zero storage.get calls throughout the entire hydrated start -> step -> stop cycle.
    expect(localStore.getCalls).toHaveLength(0);
    expect(sessionStore.getCalls).toHaveLength(0);
    expect(sessionStore.data.has("recorder.active")).toBe(false);
    expect((localStore.data.get("recorder.steps") as unknown[]).length).toBe(2);
  });

  test("inspector background guards STREAM_EMIT when inactive, cleans up on tab remove, and handles circular console.error", async () => {
    executedScripts.length = 0;

    // Inactive tab: STREAM_EMIT is dropped immediately.
    const dropped = await dispatchRuntimeMessage({
      v: PROTOCOL_VERSION,
      type: MSG.STREAM_EMIT,
      tabId: 77,
      eventData: { category: "network", method: "Network.requestWillBeSent", summary: "GET /ignored" },
    });
    expect(dropped.ok).toBe(false);
    const pollBefore = await dispatchRuntimeMessage({ v: PROTOCOL_VERSION, type: MSG.STREAM_POLL, tabId: 77 });
    expect(pollBefore.events).toEqual([]);

    // Start stream -> STREAM_EMIT buffers event.
    const started = await dispatchRuntimeMessage({ v: PROTOCOL_VERSION, type: MSG.STREAM_START, tabId: 77 });
    expect(started.active).toBe(true);
    await dispatchRuntimeMessage({
      v: PROTOCOL_VERSION,
      type: MSG.STREAM_EMIT,
      tabId: 77,
      eventData: { category: "network", method: "Network.requestWillBeSent", summary: "GET /ok" },
    });
    const pollActive = await dispatchRuntimeMessage({ v: PROTOCOL_VERSION, type: MSG.STREAM_POLL, tabId: 77 });
    expect((pollActive.events as StreamEvent[]).length).toBe(1);

    // Closing the tab deletes both the buffer and the active set entry.
    for (const fn of tabRemovedListeners) fn(77, { windowId: 1, isWindowClosing: false });
    const pollAfterClose = await dispatchRuntimeMessage({ v: PROTOCOL_VERSION, type: MSG.STREAM_POLL, tabId: 77 });
    expect(pollAfterClose.events).toEqual([]);
    await dispatchRuntimeMessage({
      v: PROTOCOL_VERSION,
      type: MSG.STREAM_EMIT,
      tabId: 77,
      eventData: { category: "network", method: "Network.requestWillBeSent", summary: "GET /after-close" },
    });
    const pollStillEmpty = await dispatchRuntimeMessage({ v: PROTOCOL_VERSION, type: MSG.STREAM_POLL, tabId: 77 });
    expect(pollStillEmpty.events).toEqual([]);

    // Verify inPageMonitor's console.error wrapper safely handles circular objects without throwing.
    const monitorInjection = executedScripts.find((inj) => "func" in inj && inj.world === "MAIN");
    expect(monitorInjection && "func" in monitorInjection).toBe(true);
    const page = installDom("");
    const posted: unknown[] = [];
    const origError = console.error;
    page.window.postMessage = ((data: unknown) => {
      posted.push(data);
    }) as typeof page.window.postMessage;
    console.error = () => undefined;
    try {
      if (monitorInjection && "func" in monitorInjection && typeof monitorInjection.func === "function") {
        monitorInjection.func();
      }
      const circular: Record<string, unknown> = { label: "boom" };
      circular.self = circular;
      expect(() => console.error("failed", circular)).not.toThrow();
      expect(posted.some((m) => typeof m === "object" && m !== null && (m as Record<string, unknown>).source === "sbrs-stream")).toBe(true);
    } finally {
      console.error = origError;
      page.restore();
    }
  });

  test("Stream view is lazy on render, stops on hide, preserves input focus, and appends rows incrementally via rAF", async () => {
    const page = installDom("");
    const rafQueue: FrameRequestCallback[] = [];
    page.window.requestAnimationFrame = ((cb: FrameRequestCallback) => {
      rafQueue.push(cb);
      return rafQueue.length;
    }) as unknown as typeof page.window.requestAnimationFrame;
    page.window.cancelAnimationFrame = (() => undefined) as unknown as typeof page.window.cancelAnimationFrame;

    try {
      const view = must(views.find((v) => v.id === "stream"), "stream view");
      const root = page.document.createElement("section");
      page.document.body.append(root);
      const calls: { type: string; payload?: Record<string, unknown> }[] = [];
      const ctx: ViewContext = {
        call: async <K extends keyof Replies>(type: K, payload?: Record<string, unknown>): Promise<Replies[K]> => {
          calls.push({ type, ...(payload ? { payload } : {}) });
          if (type === MSG.STREAM_START) return { active: true, count: 0 } as unknown as Replies[K];
          if (type === MSG.STREAM_POLL) return { events: [] } as unknown as Replies[K];
          if (type === MSG.STREAM_STOP) return { active: false } as unknown as Replies[K];
          return { ok: true } as unknown as Replies[K];
        },
        activeTab: async () => ({ id: 99 } as chrome.tabs.Tab),
        notify: () => undefined,
        params: new URLSearchParams(),
        onChange: () => undefined,
      };

      // Mounting the view must NOT start streaming eagerly.
      view.render(root, ctx);
      expect(calls).toHaveLength(0);

      const inputBefore = must(root.querySelector<HTMLInputElement>("input[type='text']"), "stream search input");
      inputBefore.focus();

      // Showing the tab starts streaming and polls buffered events.
      await view.show?.(root, ctx);
      expect(calls.map((c) => c.type)).toEqual([MSG.STREAM_START, MSG.STREAM_POLL]);

      // Two live events arriving in the same frame coalesce into ONE rAF flush.
      const ev1 = createStreamEvent(99, "network", "Network.responseReceived", "GET /api/one", { status: 200, url: "https://example.com/api/one" });
      const ev2 = createStreamEvent(99, "console", "Runtime.consoleAPICalled", "console.error: oops", { severity: "error" });
      for (const listener of runtimeListeners) {
        listener({ v: PROTOCOL_VERSION, type: MSG.STREAM_EVENT, event: ev1 }, {}, () => undefined);
        listener({ v: PROTOCOL_VERSION, type: MSG.STREAM_EVENT, event: ev2 }, {}, () => undefined);
      }
      expect(rafQueue).toHaveLength(1);
      rafQueue.shift()?.(16);

      const rowsAfterFirst = [...root.querySelectorAll(".stream-row")];
      expect(rowsAfterFirst).toHaveLength(2);
      const firstRowRef = rowsAfterFirst[0];

      // Search input is the exact same DOM node and never detached.
      expect(root.querySelector("input[type='text']")).toBe(inputBefore);

      // Third event appends incrementally without recreating existing row DOM nodes.
      const ev3 = createStreamEvent(99, "network", "Network.responseReceived", "GET /api/two", { status: 201, url: "https://example.com/api/two" });
      for (const listener of runtimeListeners) {
        listener({ v: PROTOCOL_VERSION, type: MSG.STREAM_EVENT, event: ev3 }, {}, () => undefined);
      }
      expect(rafQueue).toHaveLength(1);
      rafQueue.shift()?.(32);

      const rowsAfterSecond = [...root.querySelectorAll(".stream-row")];
      expect(rowsAfterSecond).toHaveLength(3);
      expect(rowsAfterSecond[0]).toBe(firstRowRef);
      expect(root.querySelector("input[type='text']")).toBe(inputBefore);

      // Typing in the filter keeps the exact same input node and filters rows.
      inputBefore.value = "/api/two";
      inputBefore.dispatchEvent(new page.window.Event("input") as unknown as Event);
      expect(root.querySelectorAll(".stream-row")).toHaveLength(1);
      expect(root.querySelector("input[type='text']")).toBe(inputBefore);

      // Hiding the tab sends STREAM_STOP.
      await view.hide?.(root, ctx);
      expect(calls[calls.length - 1]).toEqual({ type: MSG.STREAM_STOP, payload: { tabId: 99 } });
    } finally {
      page.restore();
    }
  });

  test("Record view computes preview locally and skips duplicate RECORDER_STATE on self mutations", async () => {
    const page = installDom("");
    try {
      const view = must(views.find((v) => v.id === "record"), "record view");
      const root = page.document.createElement("section");
      page.document.body.append(root);
      const calls: string[] = [];
      const changeHandlers: (() => void)[] = [];
      const fireRecorderChange = () => {
        for (const fn of changeHandlers) fn();
      };

      let snapshot: RecorderSnapshot = {
        active: true,
        tabId: 12,
        warning: null,
        steps: [{ id: "s1", type: "navigate", url: "https://example.com/" }],
        settings: { recordScroll: false, entry: "test" },
        name: "demo",
        title: "Demo",
      };

      const ctx: ViewContext = {
        call: async <K extends keyof Replies>(type: K): Promise<Replies[K]> => {
          calls.push(type);
          if (type === MSG.RECORDER_STOP) {
            snapshot = { ...snapshot, active: false };
            // Simulate background broadcasting STATE_CHANGED before reply resolves.
            fireRecorderChange();
            return snapshot as unknown as Replies[K];
          }
          if (type === MSG.RECORDER_STATE) {
            return snapshot as unknown as Replies[K];
          }
          throw new Error(`Unexpected IPC call: ${type}`);
        },
        activeTab: async () => ({ id: 12 } as chrome.tabs.Tab),
        notify: () => undefined,
        params: new URLSearchParams(),
        onChange: (area, fn) => {
          if (area === "recorder") changeHandlers.push(fn);
        },
      };

      view.render(root, ctx);
      await settle();

      // Initial mount calls RECORDER_STATE once and NEVER calls RECORDER_EXPORT for preview.
      expect(calls).toEqual([MSG.RECORDER_STATE]);
      expect(root.querySelector("pre[data-preview]")?.textContent).toContain("https://example.com/");

      // Clicking Stop triggers STATE_CHANGED during the mutation; view skips redundant RECORDER_STATE.
      calls.length = 0;
      const stopBtn = must(
        [...root.querySelectorAll("button")].find((b) => b.textContent === "Stop"),
        "Stop button",
      );
      stopBtn.click();
      await settle();
      expect(calls).toEqual([MSG.RECORDER_STOP]);

      // Burst of external STATE_CHANGED events coalesces into ONE RECORDER_STATE call.
      calls.length = 0;
      fireRecorderChange();
      fireRecorderChange();
      fireRecorderChange();
      await settle();
      expect(calls).toEqual([MSG.RECORDER_STATE]);
    } finally {
      page.restore();
    }
  });

  test("Inspector content script throttles mousemove with rAF, short-circuits hovered, and caches pruneAndCountTokens", async () => {
    const page = installDom(`<main><button id="alpha">Alpha</button><button id="beta">Beta</button></main>`);
    const rafQueue: FrameRequestCallback[] = [];
    let rafSeq = 0;
    page.window.requestAnimationFrame = ((cb: FrameRequestCallback) => {
      rafSeq++;
      rafQueue.push(cb);
      return rafSeq;
    }) as unknown as typeof page.window.requestAnimationFrame;
    page.window.cancelAnimationFrame = (() => {
      rafQueue.length = 0;
    }) as unknown as typeof page.window.cancelAnimationFrame;

    const alpha = page.$("#alpha");
    const beta = page.$("#beta");
    let targetEl: Element | null = alpha;
    page.document.elementFromPoint = () => targetEl;

    let alphaOuterReads = 0;
    const origOuter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(Object.getPrototypeOf(alpha)), "outerHTML")
      ?? Object.getOwnPropertyDescriptor(page.window.Element.prototype, "outerHTML");
    Object.defineProperty(alpha, "outerHTML", {
      configurable: true,
      get() {
        alphaOuterReads++;
        return origOuter?.get ? (origOuter.get.call(this) as string) : '<button id="alpha">Alpha</button>';
      },
    });

    const fireMove = (x: number, y: number) => {
      const ev = new page.window.MouseEvent("mousemove", { clientX: x, clientY: y, bubbles: true });
      page.document.dispatchEvent(ev as unknown as Event);
    };

    try {
      await import("../src/inspector/content.ts");
      // 4 mousemove events in one frame -> only 1 rAF scheduled.
      fireMove(10, 10);
      fireMove(12, 12);
      fireMove(14, 14);
      fireMove(16, 16);
      expect(rafQueue).toHaveLength(1);
      rafQueue.shift()?.(16);
      expect(alphaOuterReads).toBe(1);

      // Moving within the same hovered element short-circuits with zero extra work.
      fireMove(18, 18);
      rafQueue.shift()?.(32);
      expect(alphaOuterReads).toBe(1);

      // Move to beta, then back to alpha -> WeakMap cache hit on alpha.
      targetEl = beta;
      fireMove(100, 10);
      rafQueue.shift()?.(48);
      targetEl = alpha;
      fireMove(10, 10);
      rafQueue.shift()?.(64);
      expect(alphaOuterReads).toBe(1);

      // Clicking alpha reuses the cached PageArenaResult during pick(alpha).
      const clickEv = new page.window.MouseEvent("click", { clientX: 10, clientY: 10, bubbles: true });
      page.document.dispatchEvent(clickEv as unknown as Event);
      expect(alphaOuterReads).toBe(1);

      // Restarting clears the cache, so hovering alpha computes fresh once.
      const inspector = (page.window as unknown as Window).__sbrsInspector;
      inspector?.stop();
      inspector?.start();
      fireMove(10, 10);
      rafQueue.shift()?.(80);
      expect(alphaOuterReads).toBe(2);
      inspector?.stop();
    } finally {
      page.restore();
    }
  });
});
