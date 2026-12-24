// Pure converter message handler, shared between background registration and unit tests.

import {
  type ConvertResult,
  convertScript,
  isSourceFormat,
  isTargetFormat,
} from "../shared/converter/index.ts";
import type { Message } from "../shared/protocol.ts";

export function handleConvertMessage(message: Message): ConvertResult {
  if (typeof message.source !== "string") {
    throw new Error("converter/convert needs a source string");
  }
  const format = isSourceFormat(message.format) ? message.format : "auto";
  const target = isTargetFormat(message.target) ? message.target : "basecase";
  const name = typeof message.name === "string" ? message.name : undefined;
  const entry = message.entry === "main" ? "main" : "test";
  return convertScript(message.source, { format, target, name, entry });
}
