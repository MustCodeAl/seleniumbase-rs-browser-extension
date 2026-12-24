// Types for the in-browser test script converter.

import type { Entry } from "../codegen/common.ts";
import type { ExportedFile } from "../codegen/index.ts";
import type { Step } from "../steps.ts";

export type SourceFormat = "auto" | "selenium-ide" | "playwright" | "puppeteer" | "python-sb";
export type DetectedFormat = Exclude<SourceFormat, "auto">;
export type TargetFormat = "basecase" | "cdp" | "replay";

export interface ConvertOptions {
  format?: SourceFormat | undefined;
  target?: TargetFormat | undefined;
  name?: string | undefined;
  entry?: Entry | undefined;
}

export interface ConvertResult {
  detectedFormat: DetectedFormat;
  target: TargetFormat;
  title: string;
  steps: Step[];
  warnings: string[];
  output: ExportedFile;
}

export interface ParsedScript {
  title: string;
  steps: Step[];
  warnings: string[];
}

export const SOURCE_FORMATS: readonly { id: SourceFormat; label: string }[] = [
  { id: "auto", label: "Auto-detect" },
  { id: "selenium-ide", label: "Selenium IDE (.side JSON)" },
  { id: "playwright", label: "Playwright (JS/TS)" },
  { id: "puppeteer", label: "Puppeteer / Recorder JSON" },
  { id: "python-sb", label: "Python SeleniumBase" },
];

export const TARGET_FORMATS: readonly { id: TargetFormat; label: string }[] = [
  { id: "basecase", label: "seleniumbase-rs BaseCase (.rs)" },
  { id: "cdp", label: "seleniumbase-rs pure CDP (.rs)" },
  { id: "replay", label: "Chrome DevTools Recorder (.json)" },
];

export function isSourceFormat(value: unknown): value is SourceFormat {
  return SOURCE_FORMATS.some((item) => item.id === value);
}

export function isTargetFormat(value: unknown): value is TargetFormat {
  return TARGET_FORMATS.some((item) => item.id === value);
}
