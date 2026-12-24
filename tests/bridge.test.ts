import { beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { createBridgeService, type BridgeService } from "../src/bridge/service.ts";
import {
  DEFAULT_BRIDGE_URL,
  DEFAULT_NATIVE_HOST,
  isLoopbackHost,
  normalizeBridgeConfig,
  toHttpEndpoint,
  toWebSocketEndpoint,
  validateBridgeUrl,
  validateNativeHost,
} from "../src/shared/bridge.ts";
import { MSG, type Message, PROTOCOL_VERSION, type Replies, message } from "../src/shared/protocol.ts";
import { type ViewContext, views } from "../src/ui/registry.ts";
import { installDom } from "./dom.ts";
import { must } from "./support.ts";

describe("bridge URL and config validation", () => {
  test("accepts loopback http, ws, and https/wss URLs", () => {
    expect(isLoopbackHost("127.0.0.1")).toBe(true);
    expect(isLoopbackHost("localhost")).toBe(true);
    expect(isLoopbackHost("[::1]")).toBe(true);
    expect(isLoopbackHost("example.com")).toBe(false);

    expect(validateBridgeUrl(DEFAULT_BRIDGE_URL)).toEqual({
      ok: true,
      url: "http://127.0.0.1:8765",
      protocol: "http",
      isLoopback: true,
    });
    expect(validateBridgeUrl("ws://localhost:8765/ws")).toEqual({
      ok: true,
      url: "ws://localhost:8765/ws",
      protocol: "ws",
      isLoopback: true,
    });
    expect(validateBridgeUrl("https://bridge.example.com/api/")).toEqual({
      ok: true,
      url: "https://bridge.example.com/api",
      protocol: "https",
      isLoopback: false,
    });
    expect(validateBridgeUrl("wss://bridge.example.com/stream")).toEqual({
      ok: true,
      url: "wss://bridge.example.com/stream",
      protocol: "wss",
      isLoopback: false,
    });
  });

  test("rejects non-loopback http/ws URLs unless allowInsecureRemote is true", () => {
    const blockedHttp = validateBridgeUrl("http://192.168.1.50:8765");
    expect(blockedHttp.ok).toBe(false);
    const blockedWs = validateBridgeUrl("ws://bridge.example.com:8765");
    expect(blockedWs.ok).toBe(false);

    const optedIn = validateBridgeUrl("http://192.168.1.50:8765", true);
    expect(optedIn).toEqual({
      ok: true,
      url: "http://192.168.1.50:8765",
      protocol: "http",
      isLoopback: false,
    });
  });

  test("rejects credentials, unsupported schemes, and invalid native hosts", () => {
    expect(validateBridgeUrl("http://user:pass@127.0.0.1:8765").ok).toBe(false);
    expect(validateBridgeUrl("file:///tmp/bridge").ok).toBe(false);
    expect(validateBridgeUrl("javascript:alert(1)").ok).toBe(false);
    expect(validateBridgeUrl("").ok).toBe(false);

    expect(validateNativeHost(DEFAULT_NATIVE_HOST)).toEqual({ ok: true, host: DEFAULT_NATIVE_HOST });
    expect(validateNativeHost("bad host name").ok).toBe(false);
    expect(validateNativeHost("../etc/passwd").ok).toBe(false);
  });

  test("normalizes config and converts HTTP/WS endpoints", () => {
    const cfg = normalizeBridgeConfig({ url: "http://localhost:9000/", transport: "websocket" });
    expect(cfg.url).toBe("http://localhost:9000");
    expect(cfg.transport).toBe("websocket");
    expect(toHttpEndpoint(cfg.url, "/steps")).toBe("http://localhost:9000/steps");
    expect(toWebSocketEndpoint(cfg.url)).toBe("ws://localhost:9000/");
  });
});

function createStorage() {
  const map = new Map<string, unknown>();
  const area = {
    async get(keys?: string | string[] | Record<string, unknown> | null) {
      const out: Record<string, unknown> = {};
      if (typeof keys === "string") {
        if (map.has(keys)) out[keys] = map.get(keys);
      } else if (Array.isArray(keys)) {
        for (const k of keys) if (map.has(k)) out[k] = map.get(k);
      } else if (keys && typeof keys === "object") {
        for (const [k, v] of Object.entries(keys)) out[k] = map.has(k) ? map.get(k) : v;
      }
      return out;
    },
    async set(items: Record<string, unknown>) {
      for (const [k, v] of Object.entries(items)) map.set(k, v);
    },
    async remove(keys: string | string[]) {
      for (const k of Array.isArray(keys) ? keys : [keys]) map.delete(k);
    },
  } as unknown as chrome.storage.StorageArea;
  return { map, area };
}

class FakeWebSocket {
  static readonly OPEN = 1;
  static readonly CLOSED = 3;
  static sent: string[] = [];
  static instances: FakeWebSocket[] = [];
  static onSend: ((ws: FakeWebSocket, data: string) => void) | null = null;
  readyState = 0;
  private listeners = new Map<string, Set<(event?: unknown) => void>>();

  constructor(public readonly url: string) {
    FakeWebSocket.instances.push(this);
    queueMicrotask(() => {
      this.readyState = FakeWebSocket.OPEN;
      this.emit("open");
    });
  }

  addEventListener(type: string, fn: (event?: unknown) => void): void {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(fn);
  }

  removeEventListener(type: string, fn: (event?: unknown) => void): void {
    this.listeners.get(type)?.delete(fn);
  }

  listenerCount(type: string): number {
    return this.listeners.get(type)?.size ?? 0;
  }

  send(data: string): void {
    FakeWebSocket.sent.push(data);
    if (FakeWebSocket.onSend) {
      FakeWebSocket.onSend(this, data);
      return;
    }
    const parsed = JSON.parse(data) as { id?: string; type?: string };
    queueMicrotask(() => {
      this.emit("message", {
        data: JSON.stringify({ id: parsed.id, ok: true, server: "ws-sbrs", version: "0.18.0" }),
      });
    });
  }

  close(): void {
    this.readyState = FakeWebSocket.CLOSED;
    this.emit("close");
  }

  emit(type: string, event?: unknown): void {
    for (const fn of this.listeners.get(type) ?? []) fn(event);
  }
}

describe("bridge service handlers and view", () => {
  const localStore = createStorage();
  const sessionStore = createStorage();
  const fetchCalls: { url: string; method: string; body?: string | undefined }[] = [];
  const nativeMessages: unknown[] = [];
  let nativePermitted = true;
  let broadcastCount = 0;
  let fetchHandler: (url: string, init?: RequestInit) => Response | Promise<Response> = () =>
    new Response(JSON.stringify({ server: "sbrs-mcp", version: "0.18.0" }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });

  let service: BridgeService;

  beforeAll(async () => {
    service = createBridgeService({
      local: localStore.area,
      session: sessionStore.area,
      broadcastChange: async () => {
        broadcastCount += 1;
      },
      getRuntime: () =>
        ({
          connectNative: (_host: string) => {
            const msgListeners = new Set<(reply: unknown) => void>();
            const discListeners = new Set<() => void>();
            return {
              onMessage: {
                addListener: (fn: (reply: unknown) => void) => msgListeners.add(fn),
                removeListener: (fn: (reply: unknown) => void) => msgListeners.delete(fn),
              },
              onDisconnect: {
                addListener: (fn: () => void) => discListeners.add(fn),
                removeListener: (fn: () => void) => discListeners.delete(fn),
              },
              postMessage: (payload: unknown) => {
                nativeMessages.push(payload);
                queueMicrotask(() => {
                  for (const fn of msgListeners) fn({ ok: true, server: "native-sbrs", version: "0.18.0" });
                });
              },
              disconnect: () => {
                for (const fn of discListeners) fn();
              },
            };
          },
        }) as unknown as typeof chrome.runtime,
      getPermissions: () =>
        ({
          contains: async () => nativePermitted,
        }) as unknown as typeof chrome.permissions,
      fetchFn: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        fetchCalls.push({
          url,
          method: init?.method ?? "GET",
          body: typeof init?.body === "string" ? init.body : undefined,
        });
        return fetchHandler(url, init);
      }) as typeof fetch,
      webSocketCtor: FakeWebSocket as unknown as typeof WebSocket,
    });
    await import("../src/bridge/view.ts");
  });

  beforeEach(async () => {
    fetchCalls.length = 0;
    FakeWebSocket.sent.length = 0;
    FakeWebSocket.instances.length = 0;
    FakeWebSocket.onSend = null;
    nativeMessages.length = 0;
    nativePermitted = true;
    broadcastCount = 0;
    fetchHandler = () =>
      new Response(JSON.stringify({ server: "sbrs-mcp", version: "0.18.0" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    await service.config({
      v: PROTOCOL_VERSION,
      type: MSG.BRIDGE_CONFIG,
      patch: { url: DEFAULT_BRIDGE_URL, transport: "http", nativeHost: DEFAULT_NATIVE_HOST, allowInsecureRemote: false },
    });
    await service.disconnect();
    localStore.map.delete("recorder.steps");
  });

  test("persists config in storage.local and rejects insecure remote URLs", async () => {
    await expect(
      service.config({
        v: PROTOCOL_VERSION,
        type: MSG.BRIDGE_CONFIG,
        patch: { url: "http://example.com:8765" },
      }),
    ).rejects.toThrow("Non-loopback");

    const updated = await service.config({
      v: PROTOCOL_VERSION,
      type: MSG.BRIDGE_CONFIG,
      patch: { url: "http://127.0.0.1:9123", transport: "http" },
    });
    expect(updated.config.url).toBe("http://127.0.0.1:9123");
    expect((localStore.map.get("bridge.config") as { url: string }).url).toBe("http://127.0.0.1:9123");
  });

  test("connects, pings, sends recorded steps, and disconnects over HTTP", async () => {
    const connected = await service.connect({ v: PROTOCOL_VERSION, type: MSG.BRIDGE_CONNECT });
    expect(connected.status).toBe("connected");
    expect(connected.serverInfo).toBe("sbrs-mcp v0.18.0");
    expect(fetchCalls[0]?.url).toBe("http://127.0.0.1:8765/health");

    await expect(service.sendSteps({ v: PROTOCOL_VERSION, type: MSG.BRIDGE_SEND_STEPS })).rejects.toThrow(
      "No recorded steps",
    );

    localStore.map.set("recorder.steps", [
      { type: "navigate", url: "https://example.com/" },
      { type: "click", target: { selectors: [{ kind: "id", syntax: "css", value: "#go", unique: true }] } },
    ]);

    const pushed = await service.sendSteps({ v: PROTOCOL_VERSION, type: MSG.BRIDGE_SEND_STEPS, format: "cdp" });
    expect(pushed.lastPushedCount).toBe(2);
    const postCall = must(fetchCalls.find((c) => c.method === "POST"), "POST /steps call");
    expect(postCall.url).toBe("http://127.0.0.1:8765/steps");
    const sentPayload = JSON.parse(must(postCall.body)) as { steps: unknown[]; code: { text: string } };
    expect(sentPayload.steps).toHaveLength(2);
    expect(sentPayload.code.text).toContain('page.locator("#go").click().await?;');

    const pinged = await service.ping();
    expect(typeof pinged.lastLatencyMs).toBe("number");

    const disconnected = await service.disconnect();
    expect(disconnected.status).toBe("disconnected");
    expect(broadcastCount).toBeGreaterThan(0);
  });

  test("surfaces HTTP errors in status and reply", async () => {
    fetchHandler = () => new Response("unavailable", { status: 503, statusText: "Service Unavailable" });
    await expect(service.connect({ v: PROTOCOL_VERSION, type: MSG.BRIDGE_CONNECT })).rejects.toThrow("503");

    const status = await service.status();
    expect(status.status).toBe("error");
    expect(String(status.error)).toContain("503");
  });

  test("supports WebSocket ACK correlation, error frames, timeout cleanup, and Native Messaging", async () => {
    await service.config({
      v: PROTOCOL_VERSION,
      type: MSG.BRIDGE_CONFIG,
      patch: { transport: "websocket", url: "ws://127.0.0.1:8765" },
    });

    // Unrelated ID frames are ignored until matching correlation ID arrives.
    FakeWebSocket.onSend = (ws, data) => {
      const parsed = JSON.parse(data) as { id?: string };
      queueMicrotask(() => {
        ws.emit("message", { data: JSON.stringify({ id: "unrelated-id", ok: false, error: "ignore me" }) });
        ws.emit("message", { data: JSON.stringify({ id: parsed.id, ok: true, server: "ws-sbrs", version: "0.18.0" }) });
      });
    };

    const wsConnected = await service.connect({ v: PROTOCOL_VERSION, type: MSG.BRIDGE_CONNECT });
    expect(wsConnected.status).toBe("connected");
    expect(wsConnected.serverInfo).toBe("ws-sbrs v0.18.0");
    expect(FakeWebSocket.sent.length).toBe(1);
    const firstFrame = JSON.parse(must(FakeWebSocket.sent[0])) as { id?: string; type?: string };
    expect(typeof firstFrame.id).toBe("string");
    expect(firstFrame.type).toBe("bridge/ping");

    // Push steps over WebSocket and verify correlation ID + listener cleanup.
    localStore.map.set("recorder.steps", [
      { type: "navigate", url: "https://example.com/" },
      { type: "click", target: { selectors: [{ kind: "id", syntax: "css", value: "#go", unique: true }] } },
    ]);
    const wsPushed = await service.sendSteps({ v: PROTOCOL_VERSION, type: MSG.BRIDGE_SEND_STEPS, format: "cdp" });
    expect(wsPushed.lastPushedCount).toBe(2);
    const wsInstance = must(FakeWebSocket.instances[0], "FakeWebSocket instance");
    expect(wsInstance.listenerCount("message")).toBe(0);

    // Server error frame propagates to caller and bridge error status.
    FakeWebSocket.onSend = (ws, data) => {
      const parsed = JSON.parse(data) as { id?: string };
      queueMicrotask(() => {
        ws.emit("message", { data: JSON.stringify({ id: parsed.id, ok: false, error: "Invalid steps payload" }) });
      });
    };
    await expect(service.sendSteps({ v: PROTOCOL_VERSION, type: MSG.BRIDGE_SEND_STEPS, format: "cdp" })).rejects.toThrow(
      "Invalid steps payload",
    );
    const errStatus = await service.status();
    expect(errStatus.status).toBe("error");
    expect(errStatus.error).toContain("Invalid steps payload");
    expect(wsInstance.listenerCount("message")).toBe(0);

    // Timeout cleans up listeners and surfaces error status.
    const timeoutLocal = createStorage();
    const timeoutSession = createStorage();
    const timeoutService = createBridgeService({
      local: timeoutLocal.area,
      session: timeoutSession.area,
      broadcastChange: async () => undefined,
      getRuntime: () => undefined,
      getPermissions: () => undefined,
      fetchFn: fetch,
      webSocketCtor: FakeWebSocket as unknown as typeof WebSocket,
      wsAckTimeoutMs: 25,
    });
    FakeWebSocket.onSend = () => {
      // Intentionally drop ACK to trigger timeout.
    };
    await timeoutService.config({
      v: PROTOCOL_VERSION,
      type: MSG.BRIDGE_CONFIG,
      patch: { transport: "websocket", url: "ws://127.0.0.1:8765" },
    });
    await expect(timeoutService.connect({ v: PROTOCOL_VERSION, type: MSG.BRIDGE_CONNECT })).rejects.toThrow("did not acknowledge");
    const timedOutSocket = must(FakeWebSocket.instances.at(-1), "timed out socket");
    expect(timedOutSocket.listenerCount("message")).toBe(0);
    expect(timedOutSocket.listenerCount("error")).toBe(0);

    FakeWebSocket.onSend = null;
    await service.config({ v: PROTOCOL_VERSION, type: MSG.BRIDGE_CONFIG, patch: { transport: "native" } });
    nativePermitted = false;
    await expect(service.connect({ v: PROTOCOL_VERSION, type: MSG.BRIDGE_CONNECT })).rejects.toThrow("permission");

    nativePermitted = true;
    const nativeConnected = await service.connect({ v: PROTOCOL_VERSION, type: MSG.BRIDGE_CONNECT });
    expect(nativeConnected.serverInfo).toBe("native-sbrs v0.18.0");
    expect(nativeMessages.length).toBe(1);
  });

  test("Bridge panel view renders status, validates URLs, and invokes bridge actions", async () => {
    const page = installDom("");
    try {
      const view = must(views.find((v) => v.id === "bridge"), "bridge view");
      const root = page.document.createElement("section");
      page.document.body.append(root);
      const calls: string[] = [];
      const dispatch = (type: string, payload: Record<string, unknown> = {}) => {
        const msg: Message = message(type, payload);
        switch (type) {
          case MSG.BRIDGE_STATUS:
            return service.status();
          case MSG.BRIDGE_CONFIG:
            return service.config(msg);
          case MSG.BRIDGE_CONNECT:
            return service.connect(msg);
          case MSG.BRIDGE_DISCONNECT:
            return service.disconnect();
          case MSG.BRIDGE_PING:
            return service.ping();
          case MSG.BRIDGE_SEND_STEPS:
            return service.sendSteps(msg);
          default:
            throw new Error(`unexpected call ${type}`);
        }
      };
      const ctx: ViewContext = {
        call: async <K extends keyof Replies>(type: K, payload?: Record<string, unknown>) => {
          calls.push(type);
          return (await dispatch(type, payload)) as unknown as Replies[K];
        },
        activeTab: async () => ({ id: 1 }) as chrome.tabs.Tab,
        notify: () => undefined,
        params: new URLSearchParams(),
        onChange: () => undefined,
      };
      view.render(root, ctx);
      for (let i = 0; i < 6; i++) await Promise.resolve();
      expect(calls).toContain(MSG.BRIDGE_STATUS);
      expect(root.querySelector("#bridge-url")).not.toBeNull();
      const urlInput = must(root.querySelector("#bridge-url") as HTMLInputElement | null, "url input");
      urlInput.value = "http://remote.invalid:8765";
      urlInput.dispatchEvent(new Event("input"));

      must(
        Array.from(root.querySelectorAll("button")).find((b) => b.textContent === "Connect"),
        "Connect button",
      ).click();
      expect(root.querySelector("#bridge-url")?.getAttribute("aria-invalid")).toBe("true");
      expect(root.querySelector(".problems")?.textContent).toContain("Non-loopback");

      const validInput = must(root.querySelector("#bridge-url") as HTMLInputElement | null, "url input");
      validInput.value = "http://127.0.0.1:8765";
      validInput.dispatchEvent(new Event("input"));
      must(
        Array.from(root.querySelectorAll("button")).find((b) => b.textContent === "Connect"),
        "Connect button",
      ).click();
      for (let i = 0; i < 50; i++) {
        if (root.querySelector('[role="status"]')?.textContent?.includes("Connected")) break;
        await Bun.sleep(0);
      }
      expect(calls).toContain(MSG.BRIDGE_CONNECT);
      expect(root.querySelector('[role="status"]')?.textContent).toContain("Connected");
    } finally {
      page.restore();
    }
  });
});
