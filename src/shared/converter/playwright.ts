// Playwright (JS/TS) script converter.

import { cssString } from "../escape.ts";
import { type Step, step } from "../steps.ts";
import {
  findMatchingParen,
  labelSelector,
  makeTargetStep,
  normalizeKeyName,
  parseNumberLiteral,
  parseObjectLiteral,
  parseStringLiteral,
  recordUnsupported,
  roleSelector,
  splitStatements,
  splitTopLevelArgs,
  textSelector,
} from "./common.ts";
import type { ParsedScript } from "./types.ts";

const JS_BOILERPLATE =
  /^(?:import\b|export\b|const\s+\{[^}]*\}\s*=\s*require\(|let\s+\{[^}]*\}\s*=\s*require\(|test\.(?:describe|beforeEach|afterEach|beforeAll|afterAll|use)\s*\(|describe\s*\(|it\s*\(|async\s+function\b|function\b|try\s*\{|\}\s*catch|\}\s*finally|\}\)?;?$|\{$|\}$|browser\.close\(\)|context\.close\(\)|page\.close\(\)|const\s+(?:browser|context|page)\s*=)/;

function parseLocatorExpr(expr: string, vars: ReadonlyMap<string, string>): string | null {
  let trimmed = expr.trim().replace(/^await\s+/, "");
  if (vars.has(trimmed)) return vars.get(trimmed) ?? null;

  // Strip trailing .first() / .last() / .nth(N) so the base locator still resolves.
  const chainMatch = /^([\s\S]+?)\.(first|last|nth)\(([^)]*)\)$/.exec(trimmed);
  if (chainMatch?.[1]) trimmed = chainMatch[1].trim();

  const callStart = trimmed.indexOf("(");
  if (callStart === -1) return null;
  const closeIdx = findMatchingParen(trimmed, callStart);
  if (closeIdx !== trimmed.length - 1) return null;

  const callee = trimmed.slice(0, callStart).trim();
  const args = splitTopLevelArgs(trimmed.slice(callStart + 1, closeIdx));
  const firstStr = args[0] !== undefined ? parseStringLiteral(args[0]) : null;
  const opts = args[1] !== undefined ? parseObjectLiteral(args[1]) : null;
  const exact = opts?.exact === "true";

  switch (callee) {
    case "page.locator":
      return firstStr;
    case "page.getByRole": {
      if (!firstStr) return null;
      const name = opts?.name !== undefined ? (parseStringLiteral(opts.name) ?? undefined) : undefined;
      return roleSelector(firstStr, name, exact);
    }
    case "page.getByText":
      return firstStr ? textSelector(firstStr, exact) : null;
    case "page.getByLabel":
      return firstStr ? labelSelector(firstStr, exact) : null;
    case "page.getByPlaceholder":
      return firstStr ? `[placeholder=${cssString(firstStr)}]` : null;
    case "page.getByTestId":
      return firstStr ? `[data-testid=${cssString(firstStr)}]` : null;
    default:
      return null;
  }
}

function parseSelectValue(arg: string): { text?: string; value?: string; index?: number } | null {
  const str = parseStringLiteral(arg);
  if (str !== null) return { value: str };
  const obj = parseObjectLiteral(arg);
  if (!obj) return null;
  if (obj.label !== undefined) {
    const label = parseStringLiteral(obj.label);
    if (label !== null) return { text: label };
  }
  if (obj.value !== undefined) {
    const val = parseStringLiteral(obj.value);
    if (val !== null) return { value: val };
  }
  if (obj.index !== undefined) {
    const idx = parseNumberLiteral(obj.index);
    if (idx !== null && idx >= 0) return { index: Math.trunc(idx) };
  }
  return null;
}

function parseScreenshotPath(args: string[]): string {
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

function handleExpect(
  stmt: string,
  line: number,
  vars: ReadonlyMap<string, string>,
  steps: Step[],
  warnings: string[],
): boolean {
  if (!stmt.startsWith("expect(")) return false;
  const closeExpect = findMatchingParen(stmt, "expect".length);
  if (closeExpect === -1) return false;
  const subject = stmt.slice("expect(".length, closeExpect).trim();
  const rest = stmt.slice(closeExpect + 1).trim();
  const match = /^\.([A-Za-z_][A-Za-z0-9_]*)\(([\s\S]*)\)$/.exec(rest);
  if (!match?.[1]) {
    recordUnsupported(steps, warnings, line, `unsupported expectation ${stmt}`);
    return true;
  }
  const method = match[1];
  const args = splitTopLevelArgs(match[2] ?? "");
  const arg0 = args[0] !== undefined ? parseStringLiteral(args[0]) : null;

  if (subject === "page") {
    if (method === "toHaveURL" && arg0 !== null) {
      steps.push(step("assertUrl", { url: arg0 }));
      return true;
    }
    if (method === "toHaveTitle" && arg0 !== null) {
      steps.push(step("assertTitle", { text: arg0 }));
      return true;
    }
    recordUnsupported(steps, warnings, line, `unsupported page expectation ${method}`);
    return true;
  }

  const selector = parseLocatorExpr(subject, vars);
  if (!selector) {
    recordUnsupported(steps, warnings, line, `cannot resolve locator in expect(${subject})`);
    return true;
  }

  switch (method) {
    case "toContainText":
      if (arg0 !== null) steps.push(makeTargetStep("assertText", selector, { text: arg0 }));
      else recordUnsupported(steps, warnings, line, "toContainText expected a string literal");
      return true;
    case "toHaveText":
      if (arg0 !== null) steps.push(makeTargetStep("assertExactText", selector, { text: arg0 }));
      else recordUnsupported(steps, warnings, line, "toHaveText expected a string literal");
      return true;
    case "toBeVisible":
      steps.push(makeTargetStep("assertElement", selector));
      return true;
    default:
      recordUnsupported(steps, warnings, line, `unsupported locator expectation ${method}`);
      return true;
  }
}

function handleLocatorAction(
  receiver: string,
  method: string,
  args: string[],
  line: number,
  vars: ReadonlyMap<string, string>,
  steps: Step[],
  warnings: string[],
): boolean {
  const selector = parseLocatorExpr(receiver, vars);
  if (!selector) return false;
  const arg0 = args[0] !== undefined ? parseStringLiteral(args[0]) : null;

  switch (method) {
    case "click":
      steps.push(makeTargetStep("click", selector));
      return true;
    case "dblclick":
      steps.push(makeTargetStep("doubleClick", selector));
      return true;
    case "hover":
      steps.push(makeTargetStep("hover", selector));
      return true;
    case "fill":
    case "type":
      if (arg0 !== null) steps.push(makeTargetStep("change", selector, { value: arg0 }));
      else recordUnsupported(steps, warnings, line, `${method} expected a string value`);
      return true;
    case "press": {
      const key = arg0 !== null ? normalizeKeyName(arg0) : null;
      if (key !== null) steps.push(makeTargetStep("keyPress", selector, { key }));
      else recordUnsupported(steps, warnings, line, `unsupported key in press(${args[0] ?? ""})`);
      return true;
    }
    case "check":
      steps.push(makeTargetStep("check", selector));
      return true;
    case "uncheck":
      steps.push(makeTargetStep("uncheck", selector));
      return true;
    case "selectOption": {
      const selected = args[0] !== undefined ? parseSelectValue(args[0]) : null;
      if (selected) steps.push(makeTargetStep("select", selector, selected));
      else recordUnsupported(steps, warnings, line, "selectOption expected string or { label | value | index }");
      return true;
    }
    case "waitFor": {
      const opts = args[0] !== undefined ? parseObjectLiteral(args[0]) : null;
      const state = opts?.state ? parseStringLiteral(opts.state) : null;
      steps.push(makeTargetStep("waitFor", selector, { visible: state !== "attached" }));
      return true;
    }
    case "scrollIntoViewIfNeeded":
      steps.push(makeTargetStep("scrollIntoView", selector));
      return true;
    default:
      recordUnsupported(steps, warnings, line, `unsupported locator action ${method}`);
      return true;
  }
}

export function parsePlaywright(source: string): ParsedScript {
  const steps: Step[] = [];
  const warnings: string[] = [];
  const vars = new Map<string, string>();
  let title = "playwright_test";

  for (const { line, text } of splitStatements(source, "js")) {
    const clean = text.replace(/;+$/, "").trim();
    if (!clean) continue;

    const testMatch = /^(?:test(?:\.(?:only|skip))?|it)\(\s*(['"`][^'"`]+['"`])/.exec(clean);
    if (testMatch?.[1]) {
      const parsedTitle = parseStringLiteral(testMatch[1]);
      if (parsedTitle && title === "playwright_test") title = parsedTitle;
      continue;
    }

    const varMatch = /^(?:const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*=\s*([\s\S]+)$/.exec(clean);
    if (varMatch?.[1] && varMatch[2]) {
      const resolved = parseLocatorExpr(varMatch[2], vars);
      if (resolved) {
        vars.set(varMatch[1], resolved);
        continue;
      }
    }

    const stmt = clean.replace(/^await\s+/, "").trim();
    if (JS_BOILERPLATE.test(stmt)) continue;

    if (handleExpect(stmt, line, vars, steps, warnings)) continue;

    const lastDot = findLastTopLevelDot(stmt);
    if (lastDot === -1) {
      recordUnsupported(steps, warnings, line, `unrecognized statement ${stmt}`);
      continue;
    }

    const receiver = stmt.slice(0, lastDot).trim();
    const tail = stmt.slice(lastDot + 1).trim();
    const callOpen = tail.indexOf("(");
    const callClose = callOpen !== -1 ? findMatchingParen(tail, callOpen) : -1;
    if (callOpen === -1 || callClose !== tail.length - 1) {
      recordUnsupported(steps, warnings, line, `unrecognized statement ${stmt}`);
      continue;
    }

    const method = tail.slice(0, callOpen).trim();
    const args = splitTopLevelArgs(tail.slice(callOpen + 1, callClose));

    if (receiver === "page.keyboard" && (method === "press" || method === "type")) {
      const val = args[0] !== undefined ? parseStringLiteral(args[0]) : null;
      const key = val !== null ? normalizeKeyName(val) : null;
      if (method === "press" && key !== null) steps.push(step("keyPress", { key }));
      else recordUnsupported(steps, warnings, line, `unsupported keyboard.${method}`);
      continue;
    }

    if (receiver === "page") {
      const a0 = args[0] !== undefined ? parseStringLiteral(args[0]) : null;
      const a1 = args[1] !== undefined ? parseStringLiteral(args[1]) : null;
      switch (method) {
        case "goto":
          if (a0 !== null) steps.push(step("navigate", { url: a0 }));
          else recordUnsupported(steps, warnings, line, "page.goto expected a URL string");
          break;
        case "click":
          if (a0 !== null) steps.push(makeTargetStep("click", a0));
          else recordUnsupported(steps, warnings, line, "page.click expected a selector string");
          break;
        case "dblclick":
          if (a0 !== null) steps.push(makeTargetStep("doubleClick", a0));
          else recordUnsupported(steps, warnings, line, "page.dblclick expected a selector string");
          break;
        case "hover":
          if (a0 !== null) steps.push(makeTargetStep("hover", a0));
          else recordUnsupported(steps, warnings, line, "page.hover expected a selector string");
          break;
        case "fill":
        case "type":
          if (a0 !== null && a1 !== null) steps.push(makeTargetStep("change", a0, { value: a1 }));
          else recordUnsupported(steps, warnings, line, `page.${method} expected (selector, text)`);
          break;
        case "press": {
          const key = a1 !== null ? normalizeKeyName(a1) : null;
          if (a0 !== null && key !== null) steps.push(makeTargetStep("keyPress", a0, { key }));
          else recordUnsupported(steps, warnings, line, "page.press expected (selector, key)");
          break;
        }
        case "check":
          if (a0 !== null) steps.push(makeTargetStep("check", a0));
          else recordUnsupported(steps, warnings, line, "page.check expected a selector");
          break;
        case "uncheck":
          if (a0 !== null) steps.push(makeTargetStep("uncheck", a0));
          else recordUnsupported(steps, warnings, line, "page.uncheck expected a selector");
          break;
        case "selectOption": {
          const selVal = args[1] !== undefined ? parseSelectValue(args[1]) : null;
          if (a0 !== null && selVal) steps.push(makeTargetStep("select", a0, selVal));
          else recordUnsupported(steps, warnings, line, "page.selectOption expected (selector, option)");
          break;
        }
        case "waitForSelector": {
          const opts = args[1] !== undefined ? parseObjectLiteral(args[1]) : null;
          const state = opts?.state ? parseStringLiteral(opts.state) : null;
          if (a0 !== null) steps.push(makeTargetStep("waitFor", a0, { visible: state !== "attached" }));
          else recordUnsupported(steps, warnings, line, "page.waitForSelector expected a selector");
          break;
        }
        case "waitForTimeout": {
          const ms = args[0] !== undefined ? parseNumberLiteral(args[0]) : null;
          if (ms !== null && ms >= 0) steps.push(step("sleep", { durationMs: Math.trunc(ms) }));
          else recordUnsupported(steps, warnings, line, "page.waitForTimeout expected numeric milliseconds");
          break;
        }
        case "waitForLoadState":
        case "waitForNavigation":
          steps.push(step("waitForLoad"));
          break;
        case "setViewportSize": {
          const opts = args[0] !== undefined ? parseObjectLiteral(args[0]) : null;
          const w = opts?.width !== undefined ? parseNumberLiteral(opts.width) : null;
          const h = opts?.height !== undefined ? parseNumberLiteral(opts.height) : null;
          if (w !== null && h !== null) steps.push(step("viewport", { width: Math.trunc(w), height: Math.trunc(h) }));
          else recordUnsupported(steps, warnings, line, "page.setViewportSize expected { width, height }");
          break;
        }
        case "screenshot":
          steps.push(step("screenshot", { value: parseScreenshotPath(args) }));
          break;
        case "evaluate":
          if (a0 !== null) steps.push(step("evaluate", { value: a0 }));
          else recordUnsupported(steps, warnings, line, "page.evaluate with function literal needs manual Rust review");
          break;
        default:
          recordUnsupported(steps, warnings, line, `unsupported page.${method}`);
      }
      continue;
    }

    if (handleLocatorAction(receiver, method, args, line, vars, steps, warnings)) continue;
    recordUnsupported(steps, warnings, line, `unrecognized call ${stmt}`);
  }

  return { title, steps, warnings };
}

function findLastTopLevelDot(text: string): number {
  let depthParen = 0;
  let depthBracket = 0;
  let depthBrace = 0;
  let quote: string | null = null;
  let escaped = false;
  let lastDot = -1;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i] ?? "";
    if (quote !== null) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") quote = ch;
    else if (ch === "(") depthParen += 1;
    else if (ch === ")") depthParen = Math.max(0, depthParen - 1);
    else if (ch === "[") depthBracket += 1;
    else if (ch === "]") depthBracket = Math.max(0, depthBracket - 1);
    else if (ch === "{") depthBrace += 1;
    else if (ch === "}") depthBrace = Math.max(0, depthBrace - 1);
    else if (ch === "." && depthParen === 0 && depthBracket === 0 && depthBrace === 0) lastDot = i;
  }
  return lastDot;
}
