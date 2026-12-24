// Registers bridge/* background message handlers.

import { broadcast, registerHandler } from "../background/router.ts";
import { local, session } from "../background/store.ts";
import { ext } from "../shared/browser/api.ts";
import { MSG } from "../shared/protocol.ts";
import { createBridgeService } from "./service.ts";

const bridge = createBridgeService({
  local,
  session,
  broadcastChange: () => broadcast(MSG.STATE_CHANGED, { area: "bridge" }),
  getRuntime: () => ext.runtime,
  getPermissions: () => ext.permissions,
  fetchFn: (...args) => fetch(...args),
  webSocketCtor: typeof WebSocket === "function" ? WebSocket : undefined,
});

registerHandler(MSG.BRIDGE_STATUS, () => bridge.status());
registerHandler(MSG.BRIDGE_CONFIG, (m) => bridge.config(m));
registerHandler(MSG.BRIDGE_CONNECT, (m) => bridge.connect(m));
registerHandler(MSG.BRIDGE_DISCONNECT, () => bridge.disconnect());
registerHandler(MSG.BRIDGE_PING, () => bridge.ping());
registerHandler(MSG.BRIDGE_SEND_STEPS, (m) => bridge.sendSteps(m));
