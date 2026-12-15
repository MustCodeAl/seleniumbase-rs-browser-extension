// The recorder's side of the background: it owns the recording (the steps, which
// tab is being recorded) and answers the panel and the content script.
//
// State lives in extension storage, backed by a lazy write-through cache in
// memory, because the service worker is stopped and started by the browser at
// will. Steps are in `storage.local` so a recording survives a restart; "which
// tab is being recorded" is in `storage.session`, which is cleared when the
// browser closes. All reads and writes go through one lock.

import { ext } from "../shared/browser/api.ts";
import { generate, isExportFormat } from "../shared/codegen/index.ts";
import { isRecord } from "../shared/guards.ts";
import { MSG, type Message, type RecorderSettings, type RecorderSnapshot, message } from "../shared/protocol.ts";
import {
  type Step,
  appendStep,
  deleteStep,
  editStep,
  markNavigation,
  moveStep,
  sanitizeStep,
  shouldRecordNavigation,
  step,
} from "../shared/steps.ts";
import { broadcast, registerHandler } from "../background/router.ts";
import { RECORDABLE, accessError, injectFiles, local, makeLock, remove, session, set, stored } from "../background/store.ts";

const K_STEPS = "recorder.steps";
const K_ACTIVE = "recorder.active";
const K_SETTINGS = "recorder.settings";
const K_META = "recorder.meta";
const CONTENT_FILE = "recorder/content.js";

const DEFAULT_SETTINGS: RecorderSettings = { recordScroll: false, entry: "test" };

/** Which tab is being recorded, kept in `storage.session`. */
interface Active {
  tabId: number;
  startedAt?: number;
  /** The document of the tab that last said hello, so the same one asking again is not a new page. */
  doc?: number | null;
  warning?: string | null;
}

/** What the recording is called, kept with the steps. */
interface Meta {
  name?: string;
  title?: string;
}

interface State {
  steps: Step[];
  active: Active | null;
  settings: RecorderSettings;
  meta: Meta;
}

const locked = makeLock();
let cached: State | null = null;

async function load(): Promise<State> {
  if (cached !== null) return cached;
  const [localData, active] = await Promise.all([
    local.get([K_STEPS, K_SETTINGS, K_META]) as Promise<Record<string, unknown>>,
    stored<Active | null>(session, K_ACTIVE, null),
  ]);
  const steps = Array.isArray(localData[K_STEPS]) ? (localData[K_STEPS] as Step[]) : [];
  const settingsRaw = isRecord(localData[K_SETTINGS]) ? (localData[K_SETTINGS] as Partial<RecorderSettings>) : DEFAULT_SETTINGS;
  const meta = isRecord(localData[K_META]) ? (localData[K_META] as Meta) : {};
  cached = { steps, active, settings: { ...DEFAULT_SETTINGS, ...settingsRaw }, meta };
  return cached;
}

async function loadActive(): Promise<Active | null> {
  if (cached !== null) return cached.active;
  return stored<Active | null>(session, K_ACTIVE, null);
}

function snapshot(state: State): RecorderSnapshot {
  return {
    active: state.active !== null,
    tabId: state.active ? state.active.tabId : null,
    warning: state.active ? (state.active.warning ?? null) : null,
    steps: state.steps,
    settings: state.settings,
    name: state.meta.name ?? "",
    title: state.meta.title ?? "",
  };
}

async function saveSteps(state: State, steps: Step[]): Promise<void> {
  await set(local, K_STEPS, steps);
  state.steps = steps;
}

async function changed(): Promise<void> {
  await broadcast(MSG.STATE_CHANGED, { area: "recorder" });
}

async function start({ tabId, append }: Message): Promise<RecorderSnapshot> {
  if (typeof tabId !== "number") throw new Error("recorder/start needs a tabId");
  const tab = await ext.tabs.get(tabId);
  const state = await load();
  let steps = append ? state.steps : [];
  if (typeof tab.url === "string" && RECORDABLE.test(tab.url)) {
    steps = appendStep(steps, step("navigate", { url: tab.url }));
  }
  const nextActive: Active = { tabId, startedAt: Date.now() };
  const nextMeta: Meta = { ...state.meta, title: tab.title ?? "", name: state.meta.name ?? "" };
  // Active before injecting: the script asks "am I recording?" the moment it runs.
  await Promise.all([
    set(session, K_ACTIVE, nextActive),
    local.set({ [K_STEPS]: steps, [K_META]: nextMeta }),
  ]);
  state.active = nextActive;
  state.steps = steps;
  state.meta = nextMeta;
  try {
    await injectFiles(tabId, [CONTENT_FILE], tab.url);
  } catch (error) {
    await remove(session, K_ACTIVE);
    state.active = null;
    throw error;
  }
  await changed();
  return snapshot(state);
}

async function stop(): Promise<RecorderSnapshot> {
  const state = await load();
  if (state.active) {
    try {
      await ext.tabs.sendMessage(state.active.tabId, message(MSG.RECORDER_DETACH));
    } catch {
      // the tab is gone or has no script
    }
  }
  await remove(session, K_ACTIVE);
  state.active = null;
  await changed();
  return snapshot(state);
}

registerHandler(MSG.RECORDER_START, (m) => locked(() => start(m)));
registerHandler(MSG.RECORDER_STOP, () => locked(stop));
registerHandler(MSG.RECORDER_STATE, () => locked(async () => snapshot(await load())));

registerHandler(MSG.RECORDER_CLEAR, () =>
  locked(async () => {
    const state = await load();
    await saveSteps(state, []);
    await changed();
    return snapshot(state);
  }),
);

registerHandler(MSG.RECORDER_EDIT_STEP, ({ id, patch }) =>
  locked(async () => {
    if (typeof id !== "string") throw new Error("recorder/edit-step needs an id");
    const state = await load();
    await saveSteps(state, editStep(state.steps, id, isRecord(patch) ? patch : {}));
    await changed();
    return snapshot(state);
  }),
);

registerHandler(MSG.RECORDER_DELETE_STEP, ({ id }) =>
  locked(async () => {
    if (typeof id !== "string") throw new Error("recorder/delete-step needs an id");
    const state = await load();
    await saveSteps(state, deleteStep(state.steps, id));
    await changed();
    return snapshot(state);
  }),
);

registerHandler(MSG.RECORDER_MOVE_STEP, ({ id, delta }) =>
  locked(async () => {
    if (typeof id !== "string") throw new Error("recorder/move-step needs an id");
    const state = await load();
    await saveSteps(state, moveStep(state.steps, id, delta === -1 ? -1 : 1));
    await changed();
    return snapshot(state);
  }),
);

registerHandler(MSG.RECORDER_SETTINGS, ({ patch }) =>
  locked(async () => {
    const state = await load();
    const changes: Record<string, unknown> = isRecord(patch) ? patch : {};
    const next: RecorderSettings = { ...state.settings };
    if (typeof changes.recordScroll === "boolean") next.recordScroll = changes.recordScroll;
    if (changes.entry === "test" || changes.entry === "main") next.entry = changes.entry;
    const localPatch: Record<string, unknown> = { [K_SETTINGS]: next };
    let meta = state.meta;
    if (typeof changes.name === "string") {
      meta = { ...meta, name: changes.name.slice(0, 120) };
      localPatch[K_META] = meta;
    }
    await local.set(localPatch);
    state.settings = next;
    state.meta = meta;
    return snapshot(state);
  }),
);

registerHandler(MSG.RECORDER_EXPORT, ({ format, name, entry }) =>
  locked(async () => {
    const state = await load();
    if (!isExportFormat(format)) throw new Error(`unknown export format ${JSON.stringify(format)}`);
    const file = generate(format, state.steps, {
      name: typeof name === "string" && name !== "" ? name : (state.meta.name || ""),
      entry: entry === "main" ? "main" : "test",
    });
    return file;
  }),
);

/** The recording, if `sender` is the top frame of the tab being recorded. */
function recordedTab(state: State, sender: chrome.runtime.MessageSender): Active | null {
  const { active } = state;
  return active && sender.tab?.id === active.tabId && (sender.frameId ?? 0) === 0 ? active : null;
}

registerHandler(
  MSG.RECORDER_HELLO,
  ({ url, title, nav, doc }, sender) =>
    locked(async () => {
      const state = await load();
      const active = recordedTab(state, sender);
      if (!active) return { active: false };
      // The same document asking again (the script is injected on `loading` and on
      // `complete`) is not a new page.
      const sameDocument = typeof doc === "number" && active.doc === doc;
      if (!sameDocument) {
        const nextActive: Active = { ...active, doc: typeof doc === "number" ? doc : null, warning: null };
        await set(session, K_ACTIVE, nextActive);
        state.active = nextActive;
        const now = Date.now();
        let steps = state.steps;
        const navigation = typeof nav === "string" ? nav : undefined;
        let stepsChanged = false;
        if (typeof url === "string" && RECORDABLE.test(url) && shouldRecordNavigation(steps, { url, nav: navigation, now })) {
          steps = appendStep(steps, step("navigate", { url }));
          stepsChanged = true;
        } else {
          const marked = markNavigation(steps, { nav: navigation, now });
          if (marked !== steps) {
            steps = marked;
            stepsChanged = true;
          }
        }
        let nextMeta = state.meta;
        let metaChanged = false;
        if (!state.meta.title && typeof title === "string") {
          nextMeta = { ...state.meta, title: title.slice(0, 200) };
          metaChanged = true;
        }
        if (stepsChanged && metaChanged) {
          await local.set({ [K_STEPS]: steps, [K_META]: nextMeta });
          state.steps = steps;
          state.meta = nextMeta;
          await changed();
        } else if (stepsChanged) {
          await saveSteps(state, steps);
          await changed();
        } else if (metaChanged) {
          await set(local, K_META, nextMeta);
          state.meta = nextMeta;
        }
      }
      return { active: true, settings: state.settings };
    }),
  "content",
);

registerHandler(
  MSG.RECORDER_STEP,
  ({ step: raw }, sender) =>
    locked(async () => {
      const state = await load();
      if (!recordedTab(state, sender)) return { accepted: false };
      const clean = sanitizeStep(raw);
      if (!clean) return { accepted: false };
      await saveSteps(state, appendStep(state.steps, { ...clean, t: Date.now() }));
      await changed();
      return { accepted: true };
    }),
  "content",
);

ext.tabs.onUpdated.addListener((tabId, info) => {
  if (info.status !== "loading" && info.status !== "complete") return;
  void locked(async () => {
    const active = await loadActive();
    if (!active || active.tabId !== tabId) return;
    try {
      const tab = await ext.tabs.get(tabId);
      await injectFiles(tabId, [CONTENT_FILE], tab.url);
    } catch (error) {
      // Access to the new page ended with the last one (activeTab lasts for one page).
      const warning = accessError(error, undefined);
      const nextActive: Active = { ...active, warning };
      await set(session, K_ACTIVE, nextActive);
      if (cached !== null) cached.active = nextActive;
      await changed();
    }
  });
});

ext.tabs.onRemoved.addListener((tabId) => {
  void locked(async () => {
    const active = await loadActive();
    if (active && active.tabId === tabId) {
      await remove(session, K_ACTIVE);
      if (cached !== null) cached.active = null;
      await changed();
    }
  });
});
