// Service implementation for the live bridge between the Companion extension and a
// local seleniumbase-rs / sbrs-mcp / seleniumbase-rs-web process.

import { type Area, makeLock, set, stored } from "../background/storage.ts";
import {
  type BridgeConfig,
  type BridgeConnectionState,
  type BridgeSnapshot,
  DEFAULT_BRIDGE_CONFIG,
  normalizeBridgeConfig,
  toHttpEndpoint,
  toWebSocketEndpoint,
  validateNativeHost,
} from "../shared/bridge.ts";
import { generate, isExportFormat } from "../shared/codegen/index.ts";
import { errorText, isRecord } from "../shared/guards.ts";
import { type Message, PROTOCOL_VERSION } from "../shared/protocol.ts";
import { type Step, sanitizeStep } from "../shared/steps.ts";

const K_CONFIG = "bridge.config";
const K_STATE = "bridge.state";
const K_RECORDER_STEPS = "recorder.steps";
const K_RECORDER_META = "recorder.meta";
const REQUEST_TIMEOUT_MS = 5000;

interface BridgeSessionState {
  status: BridgeConnectionState;
  lastPingAt: number | null;
  lastLatencyMs: number | null;
  lastPushAt: number | null;
  lastPushedCount: number | null;
  serverInfo: string | null;
  error: string | null;
}

const DEFAULT_SESSION_STATE: BridgeSessionState = {
  status: "disconnected",
  lastPingAt: null,
  lastLatencyMs: null,
  lastPushAt: null,
  lastPushedCount: null,
  serverInfo: null,
  error: null,
};

export interface BridgeServiceDeps {
  local: Area;
  session: Area;
  broadcastChange: () => Promise<void>;
  getRuntime: () => typeof chrome.runtime | undefined;
  getPermissions: () => typeof chrome.permissions | undefined;
  fetchFn: typeof fetch;
  webSocketCtor: typeof WebSocket | undefined;
  wsAckTimeoutMs?: number | undefined;
}

export interface BridgeService {
  status(): Promise<BridgeSnapshot>;
  config(message: Message): Promise<BridgeSnapshot>;
  connect(message: Message): Promise<BridgeSnapshot>;
  disconnect(): Promise<BridgeSnapshot>;
  ping(): Promise<BridgeSnapshot>;
  sendSteps(message: Message): Promise<BridgeSnapshot>;
}

export function createBridgeService(deps: BridgeServiceDeps): BridgeService {
  const locked = makeLock();
  let cachedConfig: BridgeConfig | null = null;
  let cachedState: BridgeSessionState | null = null;
  let activeSocket: WebSocket | null = null;
  let activePort: chrome.runtime.Port | null = null;
  let wsSeq = 0;
  const wsAckTimeoutMs = deps.wsAckTimeoutMs ?? REQUEST_TIMEOUT_MS;

  async function loadConfig(): Promise<BridgeConfig> {
    if (cachedConfig !== null) return cachedConfig;
    const raw = await stored<unknown>(deps.local, K_CONFIG, DEFAULT_BRIDGE_CONFIG);
    try {
      cachedConfig = normalizeBridgeConfig(raw, DEFAULT_BRIDGE_CONFIG);
    } catch {
      cachedConfig = { ...DEFAULT_BRIDGE_CONFIG };
    }
    return cachedConfig;
  }

  async function saveConfig(next: BridgeConfig): Promise<void> {
    await set(deps.local, K_CONFIG, next);
    cachedConfig = next;
  }

  async function loadState(): Promise<BridgeSessionState> {
    if (cachedState !== null) return cachedState;
    const raw = await stored<unknown>(deps.session, K_STATE, DEFAULT_SESSION_STATE);
    if (!isRecord(raw)) {
      cachedState = { ...DEFAULT_SESSION_STATE };
      return cachedState;
    }
    const status =
      raw.status === "disconnected" || raw.status === "connecting" || raw.status === "connected" || raw.status === "error"
        ? raw.status
        : "disconnected";
    cachedState = {
      status,
      lastPingAt: typeof raw.lastPingAt === "number" ? raw.lastPingAt : null,
      lastLatencyMs: typeof raw.lastLatencyMs === "number" ? raw.lastLatencyMs : null,
      lastPushAt: typeof raw.lastPushAt === "number" ? raw.lastPushAt : null,
      lastPushedCount: typeof raw.lastPushedCount === "number" ? raw.lastPushedCount : null,
      serverInfo: typeof raw.serverInfo === "string" ? raw.serverInfo : null,
      error: typeof raw.error === "string" ? raw.error : null,
    };
    return cachedState;
  }

  async function saveState(next: BridgeSessionState): Promise<void> {
    await set(deps.session, K_STATE, next);
    cachedState = next;
  }

  async function nativeStatus(): Promise<{ nativeAvailable: boolean; nativePermitted: boolean }> {
    const runtime = deps.getRuntime();
    const nativeAvailable = typeof runtime?.connectNative === "function";
    if (!nativeAvailable) return { nativeAvailable: false, nativePermitted: false };
    const permissions = deps.getPermissions();
    if (typeof permissions?.contains !== "function") {
      return { nativeAvailable: true, nativePermitted: true };
    }
    try {
      const nativePermitted = await permissions.contains({ permissions: ["nativeMessaging"] });
      return { nativeAvailable, nativePermitted };
    } catch {
      return { nativeAvailable, nativePermitted: false };
    }
  }

  async function snapshot(config: BridgeConfig, state: BridgeSessionState): Promise<BridgeSnapshot> {
    const native = await nativeStatus();
    return {
      status: state.status,
      config: { ...config },
      lastPingAt: state.lastPingAt,
      lastLatencyMs: state.lastLatencyMs,
      lastPushAt: state.lastPushAt,
      lastPushedCount: state.lastPushedCount,
      serverInfo: state.serverInfo,
      error: state.error,
      ...native,
    };
  }

  function closeLiveHandles(): void {
    if (activeSocket) {
      try {
        activeSocket.close();
      } catch {
        // ignore close errors on stale sockets
      }
      activeSocket = null;
    }
    if (activePort) {
      try {
        activePort.disconnect();
      } catch {
        // ignore disconnect errors on stale ports
      }
      activePort = null;
    }
  }

  function effectiveTransport(config: BridgeConfig): "http" | "websocket" | "native" {
    if (config.transport === "native") return "native";
    if (config.transport === "websocket" || /^wss?:/i.test(config.url)) return "websocket";
    return "http";
  }

  async function fetchWithTimeout(url: string, init: RequestInit): Promise<Response> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    try {
      return await deps.fetchFn(url, { ...init, signal: controller.signal });
    } catch (error) {
      if (controller.signal.aborted) {
        throw new Error(`Bridge request timed out after ${REQUEST_TIMEOUT_MS}ms (${url}).`);
      }
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  function summarizeServerInfo(body: unknown, fallback: string): string {
    if (!isRecord(body)) return fallback;
    const parts: string[] = [];
    if (typeof body.server === "string" && body.server) parts.push(body.server);
    else if (typeof body.name === "string" && body.name) parts.push(body.name);
    if (typeof body.version === "string" && body.version) parts.push(`v${body.version}`);
    return parts.length > 0 ? parts.join(" ") : fallback;
  }

  async function httpHealthCheck(config: BridgeConfig): Promise<{ latencyMs: number; serverInfo: string }> {
    const started = Date.now();
    let response = await fetchWithTimeout(toHttpEndpoint(config.url, "/health"), {
      method: "GET",
      headers: { Accept: "application/json" },
    });
    if (response.status === 404) {
      response = await fetchWithTimeout(toHttpEndpoint(config.url, "/ping"), {
        method: "GET",
        headers: { Accept: "application/json" },
      });
    }
    if (!response.ok) {
      throw new Error(`Bridge HTTP ${response.status} ${response.statusText}`.trim());
    }
    const latencyMs = Math.max(0, Date.now() - started);
    let serverInfo = `HTTP ${response.status}`;
    const contentType = response.headers.get("content-type") ?? "";
    if (contentType.includes("application/json")) {
      try {
        const json: unknown = await response.json();
        serverInfo = summarizeServerInfo(json, serverInfo);
      } catch {
        // non-JSON body is still a healthy HTTP response
      }
    }
    return { latencyMs, serverInfo };
  }

  function openWebSocket(url: string): Promise<WebSocket> {
    const Ctor = deps.webSocketCtor;
    if (typeof Ctor !== "function") {
      return Promise.reject(new Error("WebSocket is not available in this runtime."));
    }
    return new Promise((resolve, reject) => {
      const ws = new Ctor(url);
      const timer = setTimeout(() => {
        try {
          ws.close();
        } catch {
          // ignore close error on timeout
        }
        reject(new Error(`WebSocket connection timed out (${url}).`));
      }, REQUEST_TIMEOUT_MS);

      const onOpen = () => {
        clearTimeout(timer);
        ws.removeEventListener("error", onError);
        ws.addEventListener("close", () => {
          if (activeSocket === ws) activeSocket = null;
        });
        resolve(ws);
      };
      const onError = () => {
        clearTimeout(timer);
        ws.removeEventListener("open", onOpen);
        reject(new Error(`Could not connect WebSocket to ${url}.`));
      };
      ws.addEventListener("open", onOpen, { once: true });
      ws.addEventListener("error", onError, { once: true });
    });
  }

  async function ensureWebSocket(config: BridgeConfig): Promise<WebSocket> {
    const openState = deps.webSocketCtor?.OPEN ?? 1;
    if (activeSocket && activeSocket.readyState === openState) {
      return activeSocket;
    }
    closeLiveHandles();
    const ws = await openWebSocket(toWebSocketEndpoint(config.url));
    activeSocket = ws;
    return ws;
  }

  function openNativePort(hostName: string): chrome.runtime.Port {
    const runtime = deps.getRuntime();
    if (typeof runtime?.connectNative !== "function") {
      throw new Error("Native messaging is not available in this browser context.");
    }
    const check = validateNativeHost(hostName);
    if (!check.ok) throw new Error(check.error);
    const port = runtime.connectNative(check.host);
    port.onDisconnect.addListener(() => {
      if (activePort === port) activePort = null;
    });
    return port;
  }

  async function ensureNativePort(config: BridgeConfig): Promise<chrome.runtime.Port> {
    const { nativeAvailable, nativePermitted } = await nativeStatus();
    if (!nativeAvailable) {
      throw new Error("Native messaging is not available in this runtime.");
    }
    if (!nativePermitted) {
      throw new Error("Native messaging permission is not granted. Click Grant Native Messaging first.");
    }
    if (activePort) return activePort;
    closeLiveHandles();
    activePort = openNativePort(config.nativeHost);
    return activePort;
  }

  function nativeRoundTrip(port: chrome.runtime.Port, payload: Record<string, unknown>): Promise<unknown> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        cleanup();
        reject(new Error(`Native host did not respond within ${REQUEST_TIMEOUT_MS}ms.`));
      }, REQUEST_TIMEOUT_MS);

      const onMessage = (reply: unknown) => {
        cleanup();
        resolve(reply);
      };
      const onDisconnect = () => {
        cleanup();
        const errMsg = deps.getRuntime()?.lastError?.message;
        reject(new Error(errMsg || "Native messaging host disconnected."));
      };
      const cleanup = () => {
        clearTimeout(timer);
        port.onMessage.removeListener(onMessage);
        port.onDisconnect.removeListener(onDisconnect);
      };

      port.onMessage.addListener(onMessage);
      port.onDisconnect.addListener(onDisconnect);
      try {
        port.postMessage(payload);
      } catch (error) {
        cleanup();
        reject(error);
      }
    });
  }

  function nextWsCorrelationId(): string {
    wsSeq += 1;
    return `ws-${Date.now().toString(36)}-${wsSeq}`;
  }

  function wsRoundTrip(ws: WebSocket, payload: Record<string, unknown>): Promise<unknown> {
    const id = nextWsCorrelationId();
    const frame = { ...payload, id };
    return new Promise((resolve, reject) => {
      let settled = false;

      const cleanup = () => {
        clearTimeout(timer);
        ws.removeEventListener("message", onMessage);
        ws.removeEventListener("error", onError);
        ws.removeEventListener("close", onClose);
      };

      const fail = (message: string) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(new Error(message));
      };

      const timer = setTimeout(() => {
        fail(`WebSocket server did not acknowledge ${String(payload.type ?? "frame")} (id=${id}) within ${wsAckTimeoutMs}ms.`);
      }, wsAckTimeoutMs);

      const onMessage = (event: MessageEvent<unknown>) => {
        if (typeof event.data !== "string") return;
        let parsed: unknown;
        try {
          parsed = JSON.parse(event.data);
        } catch {
          return;
        }
        if (!isRecord(parsed)) return;

        const replyId = typeof parsed.id === "string" ? parsed.id : typeof parsed.replyTo === "string" ? parsed.replyTo : null;
        if (replyId !== null && replyId !== id) return;
        if (replyId === null && parsed.ok !== false && typeof parsed.error !== "string") return;

        if (parsed.ok === false || (typeof parsed.error === "string" && parsed.error !== "")) {
          fail(typeof parsed.error === "string" && parsed.error ? parsed.error : "WebSocket server rejected bridge request.");
          return;
        }
        if (settled) return;
        settled = true;
        cleanup();
        resolve(parsed);
      };

      const onError = () => fail("WebSocket error while waiting for server ACK.");
      const onClose = () => fail("WebSocket closed before acknowledging bridge request.");

      ws.addEventListener("message", onMessage);
      ws.addEventListener("error", onError);
      ws.addEventListener("close", onClose);

      try {
        ws.send(JSON.stringify(frame));
      } catch (error) {
        fail(errorText(error));
      }
    });
  }

  async function pingConfigured(config: BridgeConfig): Promise<{ latencyMs: number; serverInfo: string }> {
    const transport = effectiveTransport(config);
    const started = Date.now();

    if (transport === "http") {
      return httpHealthCheck(config);
    }
    if (transport === "websocket") {
      const ws = await ensureWebSocket(config);
      const reply = await wsRoundTrip(ws, { v: PROTOCOL_VERSION, type: "bridge/ping", ts: started });
      return {
        latencyMs: Math.max(0, Date.now() - started),
        serverInfo: summarizeServerInfo(reply, `WebSocket ${toWebSocketEndpoint(config.url)}`),
      };
    }
    const port = await ensureNativePort(config);
    const reply = await nativeRoundTrip(port, { v: PROTOCOL_VERSION, type: "bridge/ping", ts: started });
    if (isRecord(reply) && reply.ok === false) {
      throw new Error(typeof reply.error === "string" ? reply.error : "Native host refused ping.");
    }
    return {
      latencyMs: Math.max(0, Date.now() - started),
      serverInfo: summarizeServerInfo(reply, `native:${config.nativeHost}`),
    };
  }

  async function applyConfigPatch(message: Message): Promise<BridgeConfig> {
    const current = await loadConfig();
    const patch = isRecord(message.patch) ? message.patch : message;
    const next = normalizeBridgeConfig(patch, current);
    if (
      next.url !== current.url ||
      next.transport !== current.transport ||
      next.nativeHost !== current.nativeHost
    ) {
      closeLiveHandles();
    }
    await saveConfig(next);
    return next;
  }

  async function loadStepsForPush(message: Message): Promise<{ steps: Step[]; name: string; title: string }> {
    const metaRaw = await stored<unknown>(deps.local, K_RECORDER_META, {});
    const meta = isRecord(metaRaw) ? metaRaw : {};
    const name = typeof message.name === "string" ? message.name : typeof meta.name === "string" ? meta.name : "";
    const title = typeof message.title === "string" ? message.title : typeof meta.title === "string" ? meta.title : "";

    if (Array.isArray(message.steps)) {
      const clean: Step[] = [];
      for (const raw of message.steps) {
        const stepItem = sanitizeStep(raw);
        if (stepItem) clean.push(stepItem);
      }
      return { steps: clean, name, title };
    }

    const storedSteps = await stored<unknown>(deps.local, K_RECORDER_STEPS, []);
    const steps = Array.isArray(storedSteps)
      ? storedSteps.map((raw) => sanitizeStep(raw)).filter((s): s is Step => s !== null)
      : [];
    return { steps, name, title };
  }

  return {
    status: () => locked(async () => snapshot(await loadConfig(), await loadState())),

    config: (message) =>
      locked(async () => {
        const config = await applyConfigPatch(message);
        const state = await loadState();
        await deps.broadcastChange();
        return snapshot(config, state);
      }),

    connect: (message) =>
      locked(async () => {
        const hasPatch = isRecord(message.patch) || "url" in message || "transport" in message || "nativeHost" in message;
        const config = hasPatch ? await applyConfigPatch(message) : await loadConfig();
        const prevState = await loadState();
        try {
          const { latencyMs, serverInfo } = await pingConfigured(config);
          const nextState: BridgeSessionState = {
            ...prevState,
            status: "connected",
            lastPingAt: Date.now(),
            lastLatencyMs: latencyMs,
            serverInfo,
            error: null,
          };
          await saveState(nextState);
          await deps.broadcastChange();
          return snapshot(config, nextState);
        } catch (error) {
          closeLiveHandles();
          const messageText = errorText(error);
          await saveState({ ...prevState, status: "error", error: messageText });
          await deps.broadcastChange();
          throw new Error(messageText);
        }
      }),

    disconnect: () =>
      locked(async () => {
        const config = await loadConfig();
        const prevState = await loadState();
        closeLiveHandles();
        const nextState: BridgeSessionState = {
          ...prevState,
          status: "disconnected",
          error: null,
        };
        await saveState(nextState);
        await deps.broadcastChange();
        return snapshot(config, nextState);
      }),

    ping: () =>
      locked(async () => {
        const config = await loadConfig();
        const prevState = await loadState();
        try {
          const { latencyMs, serverInfo } = await pingConfigured(config);
          const nextState: BridgeSessionState = {
            ...prevState,
            status: "connected",
            lastPingAt: Date.now(),
            lastLatencyMs: latencyMs,
            serverInfo,
            error: null,
          };
          await saveState(nextState);
          await deps.broadcastChange();
          return snapshot(config, nextState);
        } catch (error) {
          closeLiveHandles();
          const messageText = errorText(error);
          await saveState({ ...prevState, status: "error", error: messageText });
          await deps.broadcastChange();
          throw new Error(messageText);
        }
      }),

    sendSteps: (message) =>
      locked(async () => {
        const config = await loadConfig();
        const prevState = await loadState();
        const { steps, name, title } = await loadStepsForPush(message);
        if (steps.length === 0) {
          throw new Error("No recorded steps to send. Record steps in the Record tab first.");
        }

        const format = isExportFormat(message.format) ? message.format : "cdp";
        const generated = generate(format, steps, { name });
        const payload = {
          v: PROTOCOL_VERSION,
          type: "bridge/steps",
          name,
          title,
          steps,
          code: { format, filename: generated.filename, text: generated.text },
        };

        try {
          const transport = effectiveTransport(config);
          if (transport === "http") {
            const res = await fetchWithTimeout(toHttpEndpoint(config.url, "/steps"), {
              method: "POST",
              headers: { "Content-Type": "application/json", Accept: "application/json" },
              body: JSON.stringify(payload),
            });
            if (!res.ok) {
              throw new Error(`Bridge rejected steps with HTTP ${res.status} ${res.statusText}`.trim());
            }
          } else if (transport === "websocket") {
            const ws = await ensureWebSocket(config);
            await wsRoundTrip(ws, payload);
          } else {
            const port = await ensureNativePort(config);
            const reply = await nativeRoundTrip(port, payload);
            if (isRecord(reply) && reply.ok === false) {
              throw new Error(typeof reply.error === "string" ? reply.error : "Native host rejected steps.");
            }
          }

          const nextState: BridgeSessionState = {
            ...prevState,
            status: "connected",
            lastPushAt: Date.now(),
            lastPushedCount: steps.length,
            error: null,
          };
          await saveState(nextState);
          await deps.broadcastChange();
          return snapshot(config, nextState);
        } catch (error) {
          const messageText = errorText(error);
          await saveState({ ...prevState, status: "error", error: messageText });
          await deps.broadcastChange();
          throw new Error(messageText);
        }
      }),
  };
}
