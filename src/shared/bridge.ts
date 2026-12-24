// Pure bridge configuration, URL security validation, and snapshot types.

import { isRecord } from "./guards.ts";

export type BridgeTransport = "http" | "websocket" | "native";
export type BridgeConnectionState = "disconnected" | "connecting" | "connected" | "error";

export interface BridgeConfig {
  url: string;
  transport: BridgeTransport;
  nativeHost: string;
  allowInsecureRemote: boolean;
}

export interface BridgeSnapshot {
  status: BridgeConnectionState;
  config: BridgeConfig;
  lastPingAt: number | null;
  lastLatencyMs: number | null;
  lastPushAt: number | null;
  lastPushedCount: number | null;
  serverInfo: string | null;
  error: string | null;
  nativeAvailable: boolean;
  nativePermitted: boolean;
}

export const DEFAULT_BRIDGE_URL = "http://127.0.0.1:8765";
export const DEFAULT_NATIVE_HOST = "com.seleniumbase_rs.companion";

export const DEFAULT_BRIDGE_CONFIG: BridgeConfig = {
  url: DEFAULT_BRIDGE_URL,
  transport: "http",
  nativeHost: DEFAULT_NATIVE_HOST,
  allowInsecureRemote: false,
};

export function defaultBridgeSnapshot(config: BridgeConfig = DEFAULT_BRIDGE_CONFIG): BridgeSnapshot {
  return {
    status: "disconnected",
    config: { ...config },
    lastPingAt: null,
    lastLatencyMs: null,
    lastPushAt: null,
    lastPushedCount: null,
    serverInfo: null,
    error: null,
    nativeAvailable: false,
    nativePermitted: false,
  };
}

export function isBridgeTransport(value: unknown): value is BridgeTransport {
  return value === "http" || value === "websocket" || value === "native";
}

const LOOPBACK_IPV4 = /^127\.(?:25[0-5]|2[0-4]\d|1?\d\d?)\.(?:25[0-5]|2[0-4]\d|1?\d\d?)\.(?:25[0-5]|2[0-4]\d|1?\d\d?)$/;

export function isLoopbackHost(hostname: string): boolean {
  const normalized = hostname.trim().toLowerCase().replace(/^\[|\]$/g, "");
  return normalized === "localhost" || normalized === "::1" || LOOPBACK_IPV4.test(normalized);
}

export type BridgeUrlCheck =
  | {
      ok: true;
      url: string;
      protocol: "http" | "https" | "ws" | "wss";
      isLoopback: boolean;
    }
  | {
      ok: false;
      error: string;
    };

export function validateBridgeUrl(rawUrl: string, allowInsecureRemote = false): BridgeUrlCheck {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    return { ok: false, error: "Endpoint URL is required." };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, error: "Enter a valid endpoint URL (for example http://127.0.0.1:8765)." };
  }
  if (parsed.username !== "" || parsed.password !== "") {
    return { ok: false, error: "Endpoint URL must not embed credentials." };
  }
  const proto = parsed.protocol.slice(0, -1).toLowerCase();
  if (proto !== "http" && proto !== "https" && proto !== "ws" && proto !== "wss") {
    return { ok: false, error: "Endpoint URL must use http://, https://, ws://, or wss://." };
  }
  const loopback = isLoopbackHost(parsed.hostname);
  if ((proto === "http" || proto === "ws") && !loopback && !allowInsecureRemote) {
    return {
      ok: false,
      error: "Non-loopback http:// or ws:// URLs are blocked. Use https:// or wss://, or opt in to insecure remote.",
    };
  }
  parsed.hash = "";
  const formatted = parsed.pathname === "/" && !parsed.search ? parsed.origin : parsed.toString().replace(/\/+$/, "");
  return { ok: true, url: formatted, protocol: proto, isLoopback: loopback };
}

const NATIVE_HOST_PATTERN = /^[a-z0-9_-]+(?:\.[a-z0-9_-]+)+$/;

export function validateNativeHost(rawHost: string): { ok: true; host: string } | { ok: false; error: string } {
  const host = rawHost.trim();
  if (!host || host.length > 255 || !NATIVE_HOST_PATTERN.test(host)) {
    return {
      ok: false,
      error: "Native host name must be a reverse-DNS identifier such as com.seleniumbase_rs.companion.",
    };
  }
  return { ok: true, host };
}

export function normalizeBridgeConfig(raw: unknown, current: BridgeConfig = DEFAULT_BRIDGE_CONFIG): BridgeConfig {
  if (!isRecord(raw)) return { ...current };
  const allowInsecureRemote =
    typeof raw.allowInsecureRemote === "boolean" ? raw.allowInsecureRemote : current.allowInsecureRemote;
  const transport = isBridgeTransport(raw.transport) ? raw.transport : current.transport;

  let url = current.url;
  if (typeof raw.url === "string") {
    const check = validateBridgeUrl(raw.url, allowInsecureRemote);
    if (!check.ok) throw new Error(check.error);
    url = check.url;
  } else {
    // Re-validate existing URL if allowInsecureRemote was toggled off.
    const check = validateBridgeUrl(url, allowInsecureRemote);
    if (!check.ok) throw new Error(check.error);
  }

  let nativeHost = current.nativeHost;
  if (typeof raw.nativeHost === "string") {
    const check = validateNativeHost(raw.nativeHost);
    if (!check.ok) throw new Error(check.error);
    nativeHost = check.host;
  }

  return { url, transport, nativeHost, allowInsecureRemote };
}

export function toHttpEndpoint(baseUrl: string, path: string): string {
  const parsed = new URL(baseUrl);
  if (parsed.protocol === "ws:") parsed.protocol = "http:";
  else if (parsed.protocol === "wss:") parsed.protocol = "https:";
  const prefix = parsed.pathname.replace(/\/+$/, "");
  const suffix = path.startsWith("/") ? path : `/${path}`;
  parsed.pathname = `${prefix}${suffix}`;
  parsed.search = "";
  parsed.hash = "";
  return parsed.toString();
}

export function toWebSocketEndpoint(baseUrl: string): string {
  const parsed = new URL(baseUrl);
  if (parsed.protocol === "http:") parsed.protocol = "ws:";
  else if (parsed.protocol === "https:") parsed.protocol = "wss:";
  parsed.hash = "";
  return parsed.toString();
}
