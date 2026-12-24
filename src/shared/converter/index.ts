// In-browser converter entry point: auto-detects or parses Selenium IDE, Playwright,
// Puppeteer / DevTools Recorder JSON, and Python SeleniumBase scripts into Step[],
// then generates BaseCase, sb_cdp, or DevTools Replay output via src/shared/codegen/.

import { type ExportFormat, generate } from "../codegen/index.ts";
import { detectFormat } from "./detect.ts";
import { parsePlaywright } from "./playwright.ts";
import { parsePuppeteer } from "./puppeteer.ts";
import { parsePythonSb } from "./python-sb.ts";
import { parseSeleniumIde } from "./selenium-ide.ts";
import type { ConvertOptions, ConvertResult, DetectedFormat, ParsedScript, TargetFormat } from "./types.ts";

export { detectFormat } from "./detect.ts";
export {
  SOURCE_FORMATS,
  TARGET_FORMATS,
  isSourceFormat,
  isTargetFormat,
  type ConvertOptions,
  type ConvertResult,
  type SourceFormat,
  type TargetFormat,
} from "./types.ts";

function toExportFormat(target: TargetFormat): ExportFormat {
  return target === "replay" ? "devtools" : target;
}

function parseByFormat(format: DetectedFormat, source: string): ParsedScript {
  switch (format) {
    case "selenium-ide":
      return parseSeleniumIde(source);
    case "playwright":
      return parsePlaywright(source);
    case "puppeteer":
      return parsePuppeteer(source);
    case "python-sb":
      return parsePythonSb(source);
  }
}

/** Converts a user-provided test script into Steps, warnings, and Rust/Replay output. */
export function convertScript(source: string, options: ConvertOptions = {}): ConvertResult {
  if (typeof source !== "string" || source.trim() === "") {
    throw new Error("Paste a test script or load a file before converting.");
  }
  const requested = options.format ?? "auto";
  const detectedFormat: DetectedFormat = requested === "auto" ? detectFormat(source) : requested;
  const target: TargetFormat = options.target ?? "basecase";
  const parsed = parseByFormat(detectedFormat, source);
  const title = options.name?.trim() || parsed.title || "converted_test";
  const output = generate(toExportFormat(target), parsed.steps, {
    name: title,
    entry: options.entry ?? "test",
  });
  return {
    detectedFormat,
    target,
    title,
    steps: parsed.steps,
    warnings: parsed.warnings,
    output,
  };
}
