// The Stream view: Real-time BiDi / CDP Event Streamer.
// Streams network requests and console errors in a compact side panel.

import { h } from "../../shared/browser/dom.ts";
import { downloadFile } from "../../shared/download.ts";
import { errorText } from "../../shared/guards.ts";
import { MSG, isMessage, type Message } from "../../shared/protocol.ts";
import type { StreamEvent } from "../../shared/streamer.ts";
import { copyButton } from "../../shared/pickview.ts";
import { registerView } from "../registry.ts";
import { ext } from "../../shared/browser/api.ts";

interface StreamController {
  show(): Promise<void>;
  hide(): Promise<void>;
}

const MAX_EVENTS = 200;
const controllers = new WeakMap<HTMLElement, StreamController>();

registerView({
  id: "stream",
  title: "Stream",
  order: 40,
  render(root, ctx) {
    let events: StreamEvent[] = [];
    let errorCount = 0;
    let networkCount = 0;
    let filterCategory: "all" | "error" | "network" = "all";
    let searchText = "";
    let paused = false;
    let visible = false;
    let activeTabId: number | null = null;
    let expandedId: string | null = null;
    let expandedDetail: HTMLElement | null = null;
    const rowById = new Map<string, HTMLElement>();
    let pendingAppend: StreamEvent[] = [];
    let pendingRafId: number | null = null;

    function cancelPendingFlush(): void {
      pendingAppend = [];
      if (pendingRafId !== null) {
        window.cancelAnimationFrame(pendingRafId);
        pendingRafId = null;
      }
    }

    const liveBadgeText = h("span", { text: "🟢 Live" });
    const liveBadge = h(
      "span",
      {
        class: "verdict match",
        style: "display: inline-flex; align-items: center; gap: 4px;",
      },
      liveBadgeText,
    );

    const filterAll = h("button", {
      type: "button",
      class: "primary",
      text: "All (0)",
      onclick: () => {
        filterCategory = "all";
        rebuildList();
      },
    });

    const filterErr = h("button", {
      type: "button",
      class: "",
      text: "Errors (0)",
      onclick: () => {
        filterCategory = "error";
        rebuildList();
      },
    });

    const filterNet = h("button", {
      type: "button",
      class: "",
      text: "Network (0)",
      onclick: () => {
        filterCategory = "network";
        rebuildList();
      },
    });

    const searchInput = h("input", {
      type: "text",
      value: "",
      placeholder: "Filter URL or method...",
      style: "flex: 1; min-width: 100px; font-size: 11px; padding: 2px 6px;",
    });
    searchInput.addEventListener("input", () => {
      searchText = searchInput.value;
      rebuildList();
    });

    const pauseBtn = h("button", {
      type: "button",
      text: "Pause",
      onclick: togglePause,
    });

    const clearBtn = h("button", {
      type: "button",
      text: "Clear",
      onclick: clearEvents,
    });

    const exportBtn = h("button", {
      type: "button",
      text: "Export JSONL",
      title: "Export events as NDJSON / JSONL",
      onclick: exportNdjson,
    });

    const emptyEl = h("p", {
      class: "empty",
      style: "padding: 12px; text-align: center;",
      text: "Listening for network requests and console errors...",
    });

    const listContainer = h(
      "div",
      {
        style: "margin-top: 8px; border: 1px solid var(--line); border-radius: 6px; max-height: 380px; overflow-y: auto; background: var(--bg);",
      },
      emptyEl,
    );

    function updateToolbar(): void {
      liveBadge.className = `verdict ${paused ? "unknown" : "match"}`;
      liveBadgeText.textContent = paused ? "⏸️ Paused" : "🟢 Live";
      pauseBtn.textContent = paused ? "Resume" : "Pause";
      filterAll.className = filterCategory === "all" ? "primary" : "";
      filterAll.textContent = `All (${events.length})`;
      filterErr.className = filterCategory === "error" ? "primary" : "";
      filterErr.textContent = `Errors (${errorCount})`;
      filterNet.className = filterCategory === "network" ? "primary" : "";
      filterNet.textContent = `Network (${networkCount})`;
    }

    function matchesFilter(e: StreamEvent): boolean {
      if (filterCategory === "error" && e.severity !== "error") return false;
      if (filterCategory === "network" && e.category !== "network") return false;
      if (searchText) {
        const q = searchText.toLowerCase();
        const match =
          e.summary.toLowerCase().includes(q) ||
          e.method.toLowerCase().includes(q) ||
          (typeof e.url === "string" && e.url.toLowerCase().includes(q));
        if (!match) return false;
      }
      return true;
    }

    function renderEventDetail(e: StreamEvent): HTMLElement {
      const json = JSON.stringify(e, null, 2);
      return h(
        "div",
        {
          style: "margin-top: 6px; padding: 6px; border-radius: 4px; background: var(--code-bg); cursor: default;",
          onclick: (ev: MouseEvent) => ev.stopPropagation(),
        },
        h("div", { class: "bar", style: "margin: 0 0 4px 0;" }, copyButton(json, "event JSON")),
        h("pre", { style: "margin: 0; font-size: 11px; max-height: 120px; white-space: pre-wrap;" }, h("code", { text: json })),
      );
    }

    function renderEventRow(e: StreamEvent): HTMLElement {
      const row = h(
        "div",
        {
          class: "stream-row",
          style: `padding: 4px 6px; border-bottom: 1px solid var(--line); font-family: ui-monospace, Menlo, Consolas, monospace; font-size: 11px; cursor: pointer; background: ${e.severity === "error" ? "rgba(239, 68, 68, 0.08)" : "transparent"};`,
          onclick: () => {
            if (expandedId === e.id) {
              expandedDetail?.remove();
              expandedDetail = null;
              expandedId = null;
            } else {
              expandedDetail?.remove();
              expandedId = e.id;
              expandedDetail = renderEventDetail(e);
              row.append(expandedDetail);
            }
          },
        },
        h(
          "div",
          { style: "display: flex; gap: 6px; align-items: baseline;" },
          h("span", { style: "color: var(--muted); flex: none;", text: e.timeStr }),
          h(
            "span",
            {
              class: `verdict ${e.severity === "error" ? "differs" : e.category === "network" ? "match" : "unknown"}`,
              style: "font-size: 10px; padding: 0 4px;",
              text: e.method,
            },
          ),
          e.status !== undefined
            ? h(
                "span",
                {
                  class: `badge ${e.status < 400 ? "one" : ""}`,
                  style: `font-size: 10px; padding: 0 4px; ${e.status >= 400 ? "background: var(--bad-bg); color: var(--bad-fg);" : ""}`,
                  text: String(e.status),
                },
              )
            : null,
          h("span", { style: "flex: 1; min-width: 0; word-break: break-all; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;", text: e.summary }),
        ),
      );

      if (expandedId === e.id) {
        expandedDetail = renderEventDetail(e);
        row.append(expandedDetail);
      }

      return row;
    }

    function syncEmptyState(): void {
      if (rowById.size === 0) {
        emptyEl.textContent =
          events.length === 0
            ? "Listening for network requests and console errors..."
            : "No events match current filter.";
        if (emptyEl.parentNode !== listContainer) {
          listContainer.replaceChildren(emptyEl);
        }
      } else if (emptyEl.parentNode === listContainer) {
        emptyEl.remove();
      }
    }

    function rebuildList(): void {
      cancelPendingFlush();
      rowById.clear();
      expandedDetail = null;
      const frag = document.createDocumentFragment();
      for (const e of events) {
        if (!matchesFilter(e)) continue;
        const row = renderEventRow(e);
        rowById.set(e.id, row);
        frag.append(row);
      }
      if (rowById.size > 0) {
        listContainer.replaceChildren(frag);
      } else {
        emptyEl.textContent =
          events.length === 0
            ? "Listening for network requests and console errors..."
            : "No events match current filter.";
        listContainer.replaceChildren(emptyEl);
      }
      updateToolbar();
    }

    function flushPending(): void {
      pendingRafId = null;
      const batch = pendingAppend;
      pendingAppend = [];
      if (batch.length > 0) {
        const frag = document.createDocumentFragment();
        for (const e of batch) {
          if (rowById.has(e.id) || !matchesFilter(e)) continue;
          const row = renderEventRow(e);
          rowById.set(e.id, row);
          frag.append(row);
        }
        if (frag.childNodes.length > 0) {
          if (emptyEl.parentNode === listContainer) emptyEl.remove();
          listContainer.append(frag);
        }
      }
      syncEmptyState();
      updateToolbar();
    }

    function setEvents(next: StreamEvent[]): void {
      events = next.length > MAX_EVENTS ? next.slice(next.length - MAX_EVENTS) : [...next];
      errorCount = 0;
      networkCount = 0;
      for (const e of events) {
        if (e.severity === "error") errorCount++;
        if (e.category === "network") networkCount++;
      }
      rebuildList();
    }

    function enqueueEvent(ev: StreamEvent): void {
      events.push(ev);
      if (ev.severity === "error") errorCount++;
      if (ev.category === "network") networkCount++;
      if (events.length > MAX_EVENTS) {
        const dropped = events.shift();
        if (dropped) {
          if (dropped.severity === "error") errorCount--;
          if (dropped.category === "network") networkCount--;
          const droppedRow = rowById.get(dropped.id);
          if (droppedRow) {
            droppedRow.remove();
            rowById.delete(dropped.id);
          }
          if (expandedId === dropped.id) {
            expandedId = null;
            expandedDetail = null;
          }
        }
      }
      pendingAppend.push(ev);
      if (pendingAppend.length > MAX_EVENTS) {
        pendingAppend.splice(0, pendingAppend.length - MAX_EVENTS);
      }
      if (pendingRafId === null) {
        pendingRafId = window.requestAnimationFrame(flushPending);
      }
    }

    async function initStream(): Promise<void> {
      visible = true;
      try {
        const tab = await ctx.activeTab();
        if (!visible) return;
        const nextTabId = tab.id ?? null;
        if (activeTabId !== null && activeTabId !== nextTabId) {
          void ctx.call(MSG.STREAM_STOP, { tabId: activeTabId }).catch(() => undefined);
        }
        activeTabId = nextTabId;
        if (activeTabId !== null) {
          const startedTabId = activeTabId;
          const res = await ctx.call(MSG.STREAM_START, { tabId: startedTabId });
          if (!visible) {
            void ctx.call(MSG.STREAM_STOP, { tabId: startedTabId }).catch(() => undefined);
            return;
          }
          if (res.active) {
            const pollRes = await ctx.call(MSG.STREAM_POLL, { tabId: startedTabId });
            if (!visible) return;
            setEvents(pollRes.events);
          }
        }
      } catch (err) {
        if (visible) ctx.notify(`Stream error: ${errorText(err)}`);
      }
    }

    async function stopStream(): Promise<void> {
      visible = false;
      cancelPendingFlush();
      const tid = activeTabId;
      activeTabId = null;
      if (tid !== null) {
        try {
          await ctx.call(MSG.STREAM_STOP, { tabId: tid });
        } catch {
          // tab or background already gone
        }
      }
    }

    if (ext?.runtime?.onMessage) {
      ext.runtime.onMessage.addListener((incoming: unknown) => {
        if (isMessage(incoming) && incoming.type === MSG.STREAM_EVENT) {
          const ev = (incoming as Message).event as StreamEvent | undefined;
          if (visible && ev && !paused && (activeTabId === null || ev.tabId === activeTabId)) {
            enqueueEvent(ev);
          }
        }
        return false;
      });
    }

    function clearEvents(): void {
      events = [];
      errorCount = 0;
      networkCount = 0;
      expandedId = null;
      expandedDetail = null;
      if (activeTabId !== null) void ctx.call(MSG.STREAM_CLEAR, { tabId: activeTabId });
      rebuildList();
    }

    function togglePause(): void {
      paused = !paused;
      updateToolbar();
    }

    function exportNdjson(): void {
      if (events.length === 0) return;
      const text = events.map((e) => JSON.stringify(e)).join("\n") + "\n";
      downloadFile({
        filename: `bidi_events_${Date.now()}.jsonl`,
        mime: "application/x-ndjson",
        text,
      });
    }

    root.replaceChildren(
      h(
        "div",
        { class: "bar", style: "justify-content: space-between; align-items: center;" },
        h("div", { style: "display: flex; gap: 8px; align-items: center;" }, h("h3", { style: "margin: 0;", text: "Event Stream" }), liveBadge),
        h("div", { style: "display: flex; gap: 4px;" }, pauseBtn, clearBtn, exportBtn),
      ),
      h("div", { class: "bar", style: "margin: 6px 0;" }, filterAll, filterErr, filterNet, searchInput),
      listContainer,
    );

    controllers.set(root, { show: initStream, hide: stopStream });
  },
  show(root) {
    return controllers.get(root)?.show();
  },
  hide(root) {
    return controllers.get(root)?.hide();
  },
});
