// The message protocol between the panel (popup, side panel, sidebar), the
// content scripts and the background. A message is a plain object
//
//     { v: 1, type: "<feature>/<name>", ...payload }
//
// and the reply is `{ ok: true, ...data }` or `{ ok: false, error: "..." }`.
// The background routes by `type` (src/background/router.ts); a feature adds
// types by calling `registerHandler(type, handler, from)` from its background
// module, where `from` says who may send it: "ui" (an extension page), "content"
// (a content script) or "any".
//
// Types are written here so the sender and the receiver cannot drift apart.

import type { BridgeSnapshot } from "./bridge.ts";
import type { ExportedFile } from "./codegen/index.ts";
import type { ConvertResult } from "./converter/types.ts";
import type { Fingerprint, PageProbe } from "./fingerprint/fingerprint.ts";
import { isRecord } from "./guards.ts";
import type { PickResult } from "./pickview.ts";
import type { Step } from "./steps.ts";
import type { StreamEvent } from "./streamer.ts";

export const PROTOCOL_VERSION = 1;

export const MSG = {
  // Any context.
  PING: "core/ping",

  // Panel to background.
  RECORDER_START: "recorder/start",
  RECORDER_STOP: "recorder/stop",
  RECORDER_STATE: "recorder/state",
  RECORDER_CLEAR: "recorder/clear",
  RECORDER_EDIT_STEP: "recorder/edit-step",
  RECORDER_DELETE_STEP: "recorder/delete-step",
  RECORDER_MOVE_STEP: "recorder/move-step",
  RECORDER_SETTINGS: "recorder/settings",
  RECORDER_EXPORT: "recorder/export",
  INSPECTOR_PICK: "inspector/pick",
  INSPECTOR_LAST: "inspector/last",
  INSPECTOR_PROBE: "inspector/probe",
  INSPECTOR_EVAL_SELECTOR: "inspector/eval-selector",
  STREAM_START: "stream/start",
  STREAM_STOP: "stream/stop",
  STREAM_POLL: "stream/poll",
  STREAM_CLEAR: "stream/clear",
  BRIDGE_STATUS: "bridge/status",
  BRIDGE_CONNECT: "bridge/connect",
  BRIDGE_DISCONNECT: "bridge/disconnect",
  BRIDGE_PING: "bridge/ping",
  BRIDGE_SEND_STEPS: "bridge/send-steps",
  BRIDGE_CONFIG: "bridge/config",
  CONVERTER_CONVERT: "converter/convert",

  // Content script to background.
  RECORDER_HELLO: "recorder/hello",
  RECORDER_STEP: "recorder/step",
  INSPECTOR_PICKED: "inspector/picked",
  INSPECTOR_CANCELLED: "inspector/cancelled",
  STREAM_EMIT: "stream/emit",

  // Background to a content script (runtime.tabs.sendMessage).
  RECORDER_DETACH: "recorder/detach",
  INSPECTOR_STOP: "inspector/stop",

  // Background to the panel: something changed, ask again.
  STATE_CHANGED: "core/state-changed",
  STREAM_EVENT: "stream/event",
} as const;

/** A message: the version, the type, and the payload's fields, which the receiver checks. */
export interface Message {
  v: typeof PROTOCOL_VERSION;
  type: string;
  [field: string]: unknown;
}

/** Whether `value` is a message of this protocol version; the fields beyond `type` are still unchecked. */
export function isMessage(value: unknown): value is Message {
  return isRecord(value) && value.v === PROTOCOL_VERSION && typeof value.type === "string";
}

/** A message with the protocol version. */
export function message(type: string, payload: Record<string, unknown> = {}): Message {
  return { v: PROTOCOL_VERSION, type, ...payload };
}

/** The recorder's settings, kept in extension storage. */
export interface RecorderSettings {
  recordScroll: boolean;
  entry: "test" | "main";
}

/** What the recorder tells the panel about itself. */
export interface RecorderSnapshot {
  active: boolean;
  tabId: number | null;
  warning: string | null;
  steps: Step[];
  settings: RecorderSettings;
  name: string;
  title: string;
}

export type { ExportedFile };

/** The fields of the `ok: true` answer to each message the panel sends. */
export interface Replies {
  [MSG.PING]: { name: string; version: string; browser: string };
  [MSG.RECORDER_START]: RecorderSnapshot;
  [MSG.RECORDER_STOP]: RecorderSnapshot;
  [MSG.RECORDER_STATE]: RecorderSnapshot;
  [MSG.RECORDER_CLEAR]: RecorderSnapshot;
  [MSG.RECORDER_EDIT_STEP]: RecorderSnapshot;
  [MSG.RECORDER_DELETE_STEP]: RecorderSnapshot;
  [MSG.RECORDER_MOVE_STEP]: RecorderSnapshot;
  [MSG.RECORDER_SETTINGS]: RecorderSnapshot;
  [MSG.RECORDER_EXPORT]: ExportedFile;
  [MSG.INSPECTOR_PICK]: Record<string, never>;
  [MSG.INSPECTOR_LAST]: { last: PickResult | null };
  [MSG.INSPECTOR_PROBE]: { probe: PageProbe; fingerprint: Fingerprint };
  [MSG.INSPECTOR_EVAL_SELECTOR]: { ok: boolean; count: number; sample: string; error: string | null };
  [MSG.STREAM_START]: { active: boolean; count: number };
  [MSG.STREAM_STOP]: { active: boolean };
  [MSG.STREAM_POLL]: { events: StreamEvent[] };
  [MSG.STREAM_CLEAR]: { ok: boolean };
  [MSG.STREAM_EMIT]: { ok: boolean };
  [MSG.BRIDGE_STATUS]: BridgeSnapshot;
  [MSG.BRIDGE_CONNECT]: BridgeSnapshot;
  [MSG.BRIDGE_DISCONNECT]: BridgeSnapshot;
  [MSG.BRIDGE_PING]: BridgeSnapshot;
  [MSG.BRIDGE_SEND_STEPS]: BridgeSnapshot;
  [MSG.BRIDGE_CONFIG]: BridgeSnapshot;
  [MSG.CONVERTER_CONVERT]: ConvertResult;
}
