// Selenium IDE (.side JSON) converter.

import { isRecord } from "../guards.ts";
import { type Step, step } from "../steps.ts";
import { convertSideTarget, makeTargetStep, normalizeKeyName, parseNumberLiteral } from "./common.ts";
import type { ParsedScript } from "./types.ts";

function resolveSideUrl(baseUrl: string, target: string): string {
  if (!target) return baseUrl;
  if (/^https?:\/\//i.test(target) || !baseUrl) return target;
  try {
    return new URL(target, baseUrl).toString();
  } catch {
    return target;
  }
}

function parseSideSelect(rawValue: string): { text?: string; value?: string; index?: number } {
  if (rawValue.startsWith("label=")) return { text: rawValue.slice(6) };
  if (rawValue.startsWith("value=")) return { value: rawValue.slice(6) };
  if (rawValue.startsWith("index=")) {
    const idx = parseNumberLiteral(rawValue.slice(6));
    if (idx !== null && idx >= 0) return { index: Math.trunc(idx) };
  }
  if (rawValue.startsWith("id=")) return { value: rawValue.slice(3) };
  return { text: rawValue };
}

function pickCommandTarget(cmd: Record<string, unknown>): string {
  if (typeof cmd.target === "string" && cmd.target.trim() !== "") return cmd.target;
  if (Array.isArray(cmd.targets)) {
    for (const candidate of cmd.targets) {
      if (Array.isArray(candidate) && typeof candidate[0] === "string" && candidate[0].trim() !== "") {
        return candidate[0];
      }
    }
  }
  return "";
}

function convertCommand(
  cmd: Record<string, unknown>,
  baseUrl: string,
  indexLabel: string,
  steps: Step[],
  warnings: string[],
): void {
  const command = typeof cmd.command === "string" ? cmd.command.trim() : "";
  if (!command || command.startsWith("//")) return;
  const rawTarget = pickCommandTarget(cmd);
  const value = typeof cmd.value === "string" ? cmd.value : String(cmd.value ?? "");
  const selector = convertSideTarget(rawTarget);

  const requireSelector = (what: string): boolean => {
    if (selector !== "") return true;
    const msg = `${indexLabel}: ${command} has no target (${what})`;
    warnings.push(msg);
    steps.push(step("unsupported", { description: msg }));
    return false;
  };

  switch (command) {
    case "open":
      steps.push(step("navigate", { url: resolveSideUrl(baseUrl, rawTarget) }));
      break;
    case "click":
    case "clickAt":
      if (requireSelector("selector")) steps.push(makeTargetStep("click", selector));
      break;
    case "doubleClick":
    case "doubleClickAt":
      if (requireSelector("selector")) steps.push(makeTargetStep("doubleClick", selector));
      break;
    case "mouseOver":
      if (requireSelector("selector")) steps.push(makeTargetStep("hover", selector));
      break;
    case "type":
      if (requireSelector("selector")) steps.push(makeTargetStep("change", selector, { value }));
      break;
    case "sendKeys": {
      const key = normalizeKeyName(value);
      if (key !== null && (value.startsWith("${KEY_") || key.length > 1)) {
        steps.push(
          selector
            ? makeTargetStep("keyPress", selector, { key })
            : step("keyPress", { key }),
        );
      } else if (selector) {
        steps.push(makeTargetStep("change", selector, { value }));
      } else {
        const msg = `${indexLabel}: sendKeys ${JSON.stringify(value)} has no target or named key`;
        warnings.push(msg);
        steps.push(step("unsupported", { description: msg }));
      }
      break;
    }
    case "select":
      if (requireSelector("selector")) {
        steps.push(makeTargetStep("select", selector, parseSideSelect(value)));
      }
      break;
    case "check":
      if (requireSelector("selector")) steps.push(makeTargetStep("check", selector));
      break;
    case "uncheck":
      if (requireSelector("selector")) steps.push(makeTargetStep("uncheck", selector));
      break;
    case "assertText":
    case "verifyText":
      if (requireSelector("selector")) steps.push(makeTargetStep("assertText", selector, { text: value }));
      break;
    case "assertExactText":
    case "verifyExactText":
      if (requireSelector("selector")) steps.push(makeTargetStep("assertExactText", selector, { text: value }));
      break;
    case "assertElementPresent":
    case "verifyElementPresent":
      if (requireSelector("selector")) steps.push(makeTargetStep("assertElement", selector));
      break;
    case "assertTitle":
    case "verifyTitle":
      steps.push(step("assertTitle", { text: rawTarget || value }));
      break;
    case "waitForElementVisible":
      if (requireSelector("selector")) steps.push(makeTargetStep("waitFor", selector, { visible: true }));
      break;
    case "waitForElementPresent":
      if (requireSelector("selector")) steps.push(makeTargetStep("waitFor", selector, { visible: false }));
      break;
    case "setWindowSize": {
      const sizeMatch = /^(\d+)\s*[xX,]\s*(\d+)$/.exec(rawTarget.trim());
      if (sizeMatch?.[1] && sizeMatch[2]) {
        steps.push(step("viewport", { width: Number(sizeMatch[1]), height: Number(sizeMatch[2]) }));
      } else {
        const msg = `${indexLabel}: setWindowSize expected WxH, got ${JSON.stringify(rawTarget)}`;
        warnings.push(msg);
        steps.push(step("unsupported", { description: msg }));
      }
      break;
    }
    case "pause": {
      const ms = parseNumberLiteral(rawTarget || value);
      if (ms !== null && ms >= 0) {
        steps.push(step("sleep", { durationMs: Math.trunc(ms) }));
      } else {
        const msg = `${indexLabel}: pause expected numeric milliseconds`;
        warnings.push(msg);
        steps.push(step("unsupported", { description: msg }));
      }
      break;
    }
    case "runScript":
    case "executeScript":
      if (rawTarget.trim() !== "") {
        steps.push(step("evaluate", { value: rawTarget }));
      } else {
        const msg = `${indexLabel}: ${command} has no script body`;
        warnings.push(msg);
        steps.push(step("unsupported", { description: msg }));
      }
      break;
    default: {
      const msg = `${indexLabel}: unsupported Selenium IDE command ${JSON.stringify(command)}`;
      warnings.push(msg);
      steps.push(step("unsupported", { description: msg }));
    }
  }
}

export function parseSeleniumIde(source: string): ParsedScript {
  let raw: unknown;
  try {
    raw = JSON.parse(source);
  } catch (error) {
    throw new Error(`Invalid Selenium IDE JSON: ${error instanceof Error ? error.message : String(error)}`);
  }

  const steps: Step[] = [];
  const warnings: string[] = [];
  let title = "selenium_ide_test";
  let baseUrl = "";

  if (Array.isArray(raw)) {
    raw.forEach((cmd, idx) => {
      if (isRecord(cmd)) convertCommand(cmd, baseUrl, `Command ${idx + 1}`, steps, warnings);
    });
    return { title, steps, warnings };
  }

  if (!isRecord(raw)) {
    throw new Error("Expected a Selenium IDE .side JSON object.");
  }

  if (typeof raw.url === "string") baseUrl = raw.url;
  if (typeof raw.name === "string" && raw.name.trim() !== "") title = raw.name.trim();

  if (Array.isArray(raw.tests)) {
    const tests = raw.tests.filter(isRecord);
    if (tests.length === 0) {
      warnings.push("Selenium IDE file has an empty tests array.");
      return { title, steps, warnings };
    }
    if (tests.length > 1) {
      warnings.push(`Combined ${tests.length} tests from .side project into one sequence.`);
    }
    const firstName = tests[0]?.name;
    if (typeof firstName === "string" && firstName.trim() !== "" && title === "selenium_ide_test") {
      title = firstName.trim();
    }
    tests.forEach((testObj, testIndex) => {
      const testLabel = typeof testObj.name === "string" && testObj.name ? testObj.name : `Test ${testIndex + 1}`;
      const commands = Array.isArray(testObj.commands) ? testObj.commands : [];
      commands.forEach((cmd, cmdIdx) => {
        if (isRecord(cmd)) {
          convertCommand(cmd, baseUrl, `${testLabel} #${cmdIdx + 1}`, steps, warnings);
        }
      });
    });
    return { title, steps, warnings };
  }

  if (Array.isArray(raw.commands)) {
    raw.commands.forEach((cmd, cmdIdx) => {
      if (isRecord(cmd)) convertCommand(cmd, baseUrl, `Command ${cmdIdx + 1}`, steps, warnings);
    });
    return { title, steps, warnings };
  }

  throw new Error("JSON does not look like a Selenium IDE .side project (missing tests or commands).");
}
