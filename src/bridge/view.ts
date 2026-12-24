// The Bridge view: connect to a local seleniumbase-rs / sbrs-mcp process over
// HTTP JSON, WebSocket, or optional Chrome nativeMessaging and push recorded steps.
// All network and native messaging calls run in src/bridge/background.ts.

import {
  type BridgeConnectionState,
  type BridgeSnapshot,
  type BridgeTransport,
  DEFAULT_BRIDGE_CONFIG,
  defaultBridgeSnapshot,
  isBridgeTransport,
  validateBridgeUrl,
  validateNativeHost,
} from "../shared/bridge.ts";
import { ext } from "../shared/browser/api.ts";
import { h } from "../shared/browser/dom.ts";
import { errorText } from "../shared/guards.ts";
import { MSG } from "../shared/protocol.ts";
import { registerView } from "../ui/registry.ts";

const STATUS_LABEL: Record<BridgeConnectionState, string> = {
  disconnected: "Disconnected",
  connecting: "Connecting...",
  connected: "Connected",
  error: "Error",
};

const STATUS_CLASS: Record<BridgeConnectionState, string> = {
  disconnected: "unknown",
  connecting: "unknown",
  connected: "match",
  error: "differs",
};

function formatClock(timestamp: number | null): string {
  if (timestamp === null) return "";
  return new Date(timestamp).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
}

registerView({
  id: "bridge",
  title: "Bridge",
  order: 60,
  render(root, ctx) {
    let snapshot: BridgeSnapshot = defaultBridgeSnapshot(DEFAULT_BRIDGE_CONFIG);
    let urlDraft = snapshot.config.url;
    let transportDraft: BridgeTransport = snapshot.config.transport;
    let nativeHostDraft = snapshot.config.nativeHost;
    let allowRemoteDraft = snapshot.config.allowInsecureRemote;
    let inputError: string | null = null;
    let busy = false;
    let initialized = false;

    function syncDraftsFromSnapshot(next: BridgeSnapshot): void {
      snapshot = next;
      if (!initialized) {
        urlDraft = next.config.url;
        transportDraft = next.config.transport;
        nativeHostDraft = next.config.nativeHost;
        allowRemoteDraft = next.config.allowInsecureRemote;
        initialized = true;
      }
    }

    function refresh(): void {
      ctx
        .call(MSG.BRIDGE_STATUS)
        .then((next) => {
          syncDraftsFromSnapshot(next);
          draw();
        })
        .catch((error: unknown) => {
          ctx.notify(errorText(error));
        });
    }

    function validateDrafts(): boolean {
      if (transportDraft === "native") {
        const hostCheck = validateNativeHost(nativeHostDraft);
        if (!hostCheck.ok) {
          inputError = hostCheck.error;
          return false;
        }
      } else {
        const urlCheck = validateBridgeUrl(urlDraft, allowRemoteDraft);
        if (!urlCheck.ok) {
          inputError = urlCheck.error;
          return false;
        }
      }
      inputError = null;
      return true;
    }

    function runAction(task: () => Promise<BridgeSnapshot>, successNotice?: string): void {
      if (busy) return;
      busy = true;
      ctx.notify(null);
      draw();
      (async () => {
        try {
          const next = await task();
          snapshot = next;
          urlDraft = next.config.url;
          transportDraft = next.config.transport;
          nativeHostDraft = next.config.nativeHost;
          allowRemoteDraft = next.config.allowInsecureRemote;
          if (successNotice) ctx.notify(successNotice);
        } catch (error) {
          ctx.notify(errorText(error));
          try {
            snapshot = await ctx.call(MSG.BRIDGE_STATUS);
          } catch {
            // keep current snapshot when status refresh also fails
          }
        } finally {
          busy = false;
          draw();
        }
      })().catch((error: unknown) => {
        busy = false;
        ctx.notify(errorText(error));
        draw();
      });
    }

    function saveConfig(): void {
      if (!validateDrafts()) {
        draw();
        return;
      }
      runAction(() =>
        ctx.call(MSG.BRIDGE_CONFIG, {
          patch: {
            url: urlDraft,
            transport: transportDraft,
            nativeHost: nativeHostDraft,
            allowInsecureRemote: allowRemoteDraft,
          },
        }),
      );
    }

    function connect(): void {
      if (!validateDrafts()) {
        draw();
        return;
      }
      // Request optional nativeMessaging synchronously in the user gesture before awaiting.
      if (transportDraft === "native" && snapshot.nativeAvailable && !snapshot.nativePermitted) {
        requestNativePermission()
          .then((granted) => {
            if (granted) {
              runAction(() =>
                ctx.call(MSG.BRIDGE_CONNECT, {
                  patch: {
                    url: urlDraft,
                    transport: transportDraft,
                    nativeHost: nativeHostDraft,
                    allowInsecureRemote: allowRemoteDraft,
                  },
                }),
              );
            }
          })
          .catch((error: unknown) => {
            ctx.notify(errorText(error));
          });
        return;
      }
      runAction(() =>
        ctx.call(MSG.BRIDGE_CONNECT, {
          patch: {
            url: urlDraft,
            transport: transportDraft,
            nativeHost: nativeHostDraft,
            allowInsecureRemote: allowRemoteDraft,
          },
        }),
      );
    }

    function requestNativePermission(): Promise<boolean> {
      if (typeof ext.permissions?.request !== "function") {
        ctx.notify("Optional permissions API is unavailable here.");
        return Promise.resolve(false);
      }
      return ext.permissions
        .request({ permissions: ["nativeMessaging"] })
        .then((granted) => {
          if (!granted) {
            ctx.notify("Native messaging permission was declined.");
            return false;
          }
          refresh();
          return true;
        })
        .catch((error: unknown) => {
          ctx.notify(errorText(error));
          return false;
        });
    }

    function draw(): void {
      const statusText = STATUS_LABEL[snapshot.status];
      const statusMeta = [
        snapshot.serverInfo,
        snapshot.lastLatencyMs !== null ? `${snapshot.lastLatencyMs} ms` : null,
      ]
        .filter((part): part is string => typeof part === "string" && part !== "")
        .join(" | ");

      const statusBar = h(
        "div",
        { class: "bar", role: "status" },
        h("span", { class: `verdict ${STATUS_CLASS[snapshot.status]}`, text: statusText }),
        statusMeta ? h("span", { class: "sub", text: statusMeta }) : null,
      );

      const transportSelect = h(
        "select",
        { id: "bridge-transport" },
        [
          h("option", { value: "http", text: "HTTP JSON (loopback / HTTPS)", selected: transportDraft === "http" }),
          h("option", { value: "websocket", text: "Web Socket (ws / wss)", selected: transportDraft === "websocket" }),
          h("option", { value: "native", text: "Chrome Native Messaging", selected: transportDraft === "native" }),
        ],
      );
      transportSelect.addEventListener("change", () => {
        if (isBridgeTransport(transportSelect.value)) {
          transportDraft = transportSelect.value;
          inputError = null;
          saveConfig();
        }
      });

      const endpointControls: Node[] = [];
      if (transportDraft === "native") {
        const hostInput = h("input", {
          id: "bridge-native-host",
          type: "text",
          value: nativeHostDraft,
          placeholder: "com.seleniumbase_rs.companion",
          "aria-invalid": inputError ? "true" : undefined,
        });
        hostInput.addEventListener("input", () => {
          nativeHostDraft = hostInput.value;
          inputError = null;
        });
        hostInput.addEventListener("change", () => saveConfig());

        const permNote = snapshot.nativeAvailable
          ? snapshot.nativePermitted
            ? "Native messaging permission granted."
            : "Native messaging permission not granted yet."
          : "Native messaging is unavailable in this context.";

        endpointControls.push(
          h("div", { class: "field" }, h("label", { for: "bridge-native-host", text: "Native host" }), hostInput),
          h(
            "div",
            { class: "bar" },
            h("span", { class: "sub", text: permNote }),
            snapshot.nativeAvailable && !snapshot.nativePermitted
              ? h("button", {
                  type: "button",
                  text: "Grant Native Messaging",
                  disabled: busy,
                  onclick: () => {
                    requestNativePermission().catch((error: unknown) => ctx.notify(errorText(error)));
                  },
                })
              : null,
          ),
        );
      } else {
        const urlInput = h("input", {
          id: "bridge-url",
          type: "url",
          value: urlDraft,
          placeholder: "http://127.0.0.1:8765",
          "aria-describedby": "bridge-url-help",
          "aria-invalid": inputError ? "true" : undefined,
        });
        urlInput.addEventListener("input", () => {
          urlDraft = urlInput.value;
          inputError = null;
        });
        urlInput.addEventListener("change", () => saveConfig());

        const remoteToggle = h("input", {
          id: "bridge-allow-remote",
          type: "checkbox",
          checked: allowRemoteDraft,
        });
        remoteToggle.addEventListener("change", () => {
          allowRemoteDraft = remoteToggle.checked;
          inputError = null;
          saveConfig();
        });

        endpointControls.push(
          h("div", { class: "field" }, h("label", { for: "bridge-url", text: "Endpoint URL" }), urlInput),
          h(
            "p",
            {
              id: "bridge-url-help",
              class: "sub",
              text: "Loopback http:// and ws:// URLs are allowed by default; remote hosts require https:// or wss:// unless explicitly enabled.",
            },
          ),
          h(
            "label",
            { class: "sub", for: "bridge-allow-remote" },
            remoteToggle,
            " Allow non-loopback HTTP/WS",
          ),
        );
      }

      const actions = h(
        "div",
        { class: "bar" },
        h("button", {
          type: "button",
          class: "primary",
          text: snapshot.status === "connected" ? "Reconnect" : "Connect",
          disabled: busy,
          onclick: connect,
        }),
        h("button", {
          type: "button",
          text: "Disconnect",
          disabled: busy || snapshot.status === "disconnected",
          onclick: () => runAction(() => ctx.call(MSG.BRIDGE_DISCONNECT)),
        }),
        h("button", {
          type: "button",
          text: "Ping",
          disabled: busy,
          onclick: () => {
            if (!validateDrafts()) {
              draw();
              return;
            }
            runAction(async () => {
              await ctx.call(MSG.BRIDGE_CONFIG, {
                patch: {
                  url: urlDraft,
                  transport: transportDraft,
                  nativeHost: nativeHostDraft,
                  allowInsecureRemote: allowRemoteDraft,
                },
              });
              return ctx.call(MSG.BRIDGE_PING);
            });
          },
        }),
        h("button", {
          type: "button",
          text: "Push Recorded Steps",
          disabled: busy,
          onclick: () => {
            if (!validateDrafts()) {
              draw();
              return;
            }
            runAction(
              () => ctx.call(MSG.BRIDGE_SEND_STEPS),
              "Recorded steps pushed to bridge.",
            );
          },
        }),
      );

      const errorTextToShow = inputError ?? snapshot.error;
      const errorBox = errorTextToShow
        ? h("div", { class: "problems", role: "alert" }, h("span", { text: errorTextToShow }))
        : null;

      const pushNote =
        snapshot.lastPushedCount !== null
          ? h("p", {
              class: "sub",
              text: `Last push: ${snapshot.lastPushedCount} step(s) at ${formatClock(snapshot.lastPushAt)}.`,
            })
          : h("p", {
              class: "empty",
              text: "Connect to a local seleniumbase-rs / sbrs-mcp bridge endpoint to ping it or push your recorded steps.",
            });

      const children: (Node | null)[] = [
        h("h2", { text: "Live Bridge" }),
        statusBar,
        h(
          "div",
          { class: "card" },
          h("div", { class: "field" }, h("label", { for: "bridge-transport", text: "Transport" }), transportSelect),
          ...endpointControls,
          actions,
        ),
        errorBox,
        pushNote,
      ];
      root.replaceChildren(...children.filter((node): node is Node => node !== null));
    }

    ctx.onChange("bridge", () => refresh());
    draw();
    refresh();
  },
});
