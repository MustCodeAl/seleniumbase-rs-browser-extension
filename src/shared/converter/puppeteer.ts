// Puppeteer JS/TS and Chrome DevTools Recorder JSON converter.

import { fromReplay } from "../codegen/replay.ts";
import { isRecord } from "../guards.ts";
import { type Step, step } from "../steps.ts";
import {
  findMatchingParen,
  makeTargetStep,
  normalizeKeyName,
  parseNumberLiteral,
  parseObjectLiteral,
  parseStringLiteral,
  recordUnsupported,
  splitStatements,
  splitTopLevelArgs,
} from "./common.ts";
import type { ParsedScript } from "./types.ts";

const PUPPETEER_BOILERPLATE =
  /^(?:import\b|const\s+puppeteer\b|let\s+puppeteer\b|const\s+(?:browser|page)\s*=|\(async\s*\(\)\s*=>\s*\{|async\s+function\b|function\b|try\s*\{|\}\s*catch|\}\s*finally|\}\)?(?:\(\))?;?$|\{$|\}$|browser\.close\(\)|page\.close\(\))/;

function parsePuppeteerScreenshot(args: string[]): string {
  if (args[0] === undefined) return "screenshot.png";
  const direct = parseStringLiteral(args[0]);
  if (direct !== null) return direct;
  const opts = parseObjectLiteral(args[0]);
  if (opts?.path !== undefined) {
    const path = parseStringLiteral(opts.path);
    if (path !== null) return path;
  }
  return "screenshot.png";
}

function parseReplayRecording(source: string): ParsedScript {
  let raw: unknown;
  try {
    raw = JSON.parse(source);
  } catch (error) {
    throw new Error(`Invalid DevTools Recorder JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!isRecord(raw) || !Array.isArray(raw.steps)) {
    throw new Error("Expected Chrome DevTools Recorder JSON with a steps array.");
  }
  const title = typeof raw.title === "string" && raw.title.trim() !== "" ? raw.title.trim() : "recorder_flow";
  const steps = fromReplay(raw);
  const warnings: string[] = [];
  steps.forEach((s, index) => {
    if (s.type === "unsupported") {
      warnings.push(`Step ${index + 1}: ${s.description ?? "unsupported Recorder step"}`);
    }
  });
  return { title, steps, warnings };
}

export function parsePuppeteer(source: string): ParsedScript {
  const trimmed = source.trim();
  if (trimmed.startsWith("{")) {
    try {
      const maybeJson: unknown = JSON.parse(trimmed);
      if (isRecord(maybeJson) && Array.isArray(maybeJson.steps)) {
        return parseReplayRecording(trimmed);
      }
    } catch {
      // Fall through to JS/TS parser if braces are not JSON.
    }
  }

  const steps: Step[] = [];
  const warnings: string[] = [];
  const title = "puppeteer_test";

  for (const { line, text } of splitStatements(source, "js")) {
    const stmt = text.replace(/;+$/, "").trim().replace(/^await\s+/, "").trim();
    if (!stmt || PUPPETEER_BOILERPLATE.test(stmt)) continue;

    // Unwrap Promise.all([page.waitForNavigation(), page.click(...)]) -> process inner items in order.
    const promiseAll = /^Promise\.all\(\s*\[([\s\S]*)\]\s*\)$/.exec(stmt);
    if (promiseAll?.[1]) {
      const items = splitTopLevelArgs(promiseAll[1]);
      for (const item of items) {
        convertSingleCall(item.trim(), line, steps, warnings);
      }
      continue;
    }

    convertSingleCall(stmt, line, steps, warnings);
  }

  return { title, steps, warnings };
}

function convertSingleCall(stmt: string, line: number, steps: Step[], warnings: string[]): void {
  if (/^page\.keyboard\.press\s*\(/.test(stmt)) {
    const open = stmt.indexOf("(");
    const close = findMatchingParen(stmt, open);
    if (close === stmt.length - 1) {
      const args = splitTopLevelArgs(stmt.slice(open + 1, close));
      const rawKey = args[0] !== undefined ? parseStringLiteral(args[0]) : null;
      const key = rawKey !== null ? normalizeKeyName(rawKey) : null;
      if (key !== null) steps.push(step("keyPress", { key }));
      else recordUnsupported(steps, warnings, line, "page.keyboard.press expected a supported key name");
      return;
    }
  }

  const match = /^page\.([A-Za-z_][A-Za-z0-9_]*)\(([\s\S]*)\)$/.exec(stmt);
  if (!match?.[1]) {
    recordUnsupported(steps, warnings, line, `unrecognized Puppeteer statement ${stmt}`);
    return;
  }

  const method = match[1];
  const args = splitTopLevelArgs(match[2] ?? "");
  const a0 = args[0] !== undefined ? parseStringLiteral(args[0]) : null;
  const a1 = args[1] !== undefined ? parseStringLiteral(args[1]) : null;

  switch (method) {
    case "goto":
      if (a0 !== null) steps.push(step("navigate", { url: a0 }));
      else recordUnsupported(steps, warnings, line, "page.goto expected a URL string");
      break;
    case "click":
      if (a0 !== null) steps.push(makeTargetStep("click", a0));
      else recordUnsupported(steps, warnings, line, "page.click expected a selector");
      break;
    case "type":
      if (a0 !== null && a1 !== null) steps.push(makeTargetStep("change", a0, { value: a1 }));
      else recordUnsupported(steps, warnings, line, "page.type expected (selector, text)");
      break;
    case "select":
      if (a0 !== null && a1 !== null) steps.push(makeTargetStep("select", a0, { value: a1 }));
      else recordUnsupported(steps, warnings, line, "page.select expected (selector, value)");
      break;
    case "hover":
      if (a0 !== null) steps.push(makeTargetStep("hover", a0));
      else recordUnsupported(steps, warnings, line, "page.hover expected a selector");
      break;
    case "waitForSelector": {
      const opts = args[1] !== undefined ? parseObjectLiteral(args[1]) : null;
      if (a0 !== null) steps.push(makeTargetStep("waitFor", a0, { visible: opts?.visible === "true" }));
      else recordUnsupported(steps, warnings, line, "page.waitForSelector expected a selector");
      break;
    }
    case "waitForNavigation":
      steps.push(step("waitForLoad"));
      break;
    case "waitForTimeout": {
      const ms = args[0] !== undefined ? parseNumberLiteral(args[0]) : null;
      if (ms !== null && ms >= 0) steps.push(step("sleep", { durationMs: Math.trunc(ms) }));
      else recordUnsupported(steps, warnings, line, "page.waitForTimeout expected numeric milliseconds");
      break;
    }
    case "setViewport": {
      const opts = args[0] !== undefined ? parseObjectLiteral(args[0]) : null;
      const w = opts?.width !== undefined ? parseNumberLiteral(opts.width) : null;
      const h = opts?.height !== undefined ? parseNumberLiteral(opts.height) : null;
      if (w !== null && h !== null) steps.push(step("viewport", { width: Math.trunc(w), height: Math.trunc(h) }));
      else recordUnsupported(steps, warnings, line, "page.setViewport expected { width, height }");
      break;
    }
    case "screenshot":
      steps.push(step("screenshot", { value: parsePuppeteerScreenshot(args) }));
      break;
    case "evaluate":
      if (a0 !== null) steps.push(step("evaluate", { value: a0 }));
      else recordUnsupported(steps, warnings, line, "page.evaluate with function literal needs manual Rust review");
      break;
    default:
      recordUnsupported(steps, warnings, line, `unsupported Puppeteer method page.${method}`);
  }
}
