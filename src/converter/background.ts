// Registers converter/* background message handlers.

import { registerHandler } from "../background/router.ts";
import { MSG } from "../shared/protocol.ts";
import { handleConvertMessage } from "./handler.ts";

registerHandler(MSG.CONVERTER_CONVERT, handleConvertMessage);
