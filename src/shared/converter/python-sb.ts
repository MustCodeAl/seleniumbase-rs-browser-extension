// Python SeleniumBase (BaseCase + sb.cdp) script converter.

import { type Step, step } from "../steps.ts";
import {
  makeTargetStep,
  normalizeKeyName,
  parseNumberLiteral,
  parseStringLiteral,
  recordUnsupported,
  splitPythonArgs,
  splitStatements,
} from "./common.ts";
import type { ParsedScript } from "./types.ts";

const PY_BOILERPLATE =
  /^(?:from\s+\S+\s+import\b|import\s+\S+|class\s+\w+|with\s+SB\(|if\s+__name__\s*==|BaseCase\.main\(|pass$|return\b|super\(\)\.|self\.setUp\(|self\.tearDown\()/;

function strArg(positional: string[], kwargs: Record<string, string>, index: number, ...names: string[]): string | null {
  for (const name of names) {
    if (kwargs[name] !== undefined) return parseStringLiteral(kwargs[name]);
  }
  const raw = positional[index];
  return raw !== undefined ? parseStringLiteral(raw) : null;
}

function numArg(positional: string[], kwargs: Record<string, string>, index: number, ...names: string[]): number | null {
  for (const name of names) {
    if (kwargs[name] !== undefined) return parseNumberLiteral(kwargs[name]);
  }
  const raw = positional[index];
  return raw !== undefined ? parseNumberLiteral(raw) : null;
}

function parseKeyToken(raw: string): string | null {
  const str = parseStringLiteral(raw);
  if (str !== null) return normalizeKeyName(str);
  return normalizeKeyName(raw);
}

export function parsePythonSb(source: string): ParsedScript {
  const steps: Step[] = [];
  const warnings: string[] = [];
  let title = "seleniumbase_test";

  for (const { line, text } of splitStatements(source, "python")) {
    const clean = text.trim();
    if (!clean) continue;

    const defMatch = /^(?:async\s+)?def\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(/.exec(clean);
    if (defMatch?.[1]) {
      if (title === "seleniumbase_test" && defMatch[1] !== "setUp" && defMatch[1] !== "tearDown") {
        title = defMatch[1];
      }
      continue;
    }

    if (PY_BOILERPLATE.test(clean)) continue;

    const stmt = clean.replace(/^await\s+/, "").trim();
    const sleepMatch = /^time\.sleep\(([\s\S]*)\)$/.exec(stmt);
    if (sleepMatch?.[1]) {
      const secs = parseNumberLiteral(sleepMatch[1]);
      if (secs !== null && secs >= 0) steps.push(step("sleep", { durationMs: Math.round(secs * 1000) }));
      else recordUnsupported(steps, warnings, line, "time.sleep expected a numeric literal");
      continue;
    }

    const callMatch = /^(?:self|sb)(?:\.(cdp))?\.([A-Za-z_][A-Za-z0-9_]*)\(([\s\S]*)\)$/.exec(stmt);
    if (!callMatch?.[2]) {
      recordUnsupported(steps, warnings, line, `unrecognized Python statement ${stmt}`);
      continue;
    }

    const isCdp = callMatch[1] === "cdp";
    const method = callMatch[2];
    const { positional, kwargs } = splitPythonArgs(callMatch[3] ?? "");

    switch (method) {
      case "open":
      case "get": {
        const url = strArg(positional, kwargs, 0, "url");
        if (url !== null) steps.push(step("navigate", { url }));
        else recordUnsupported(steps, warnings, line, `${method} expected a URL string`);
        break;
      }
      case "click": {
        const sel = strArg(positional, kwargs, 0, "selector");
        if (sel !== null) steps.push(makeTargetStep("click", sel));
        else recordUnsupported(steps, warnings, line, "click expected a selector");
        break;
      }
      case "double_click": {
        const sel = strArg(positional, kwargs, 0, "selector");
        if (sel !== null) steps.push(makeTargetStep("doubleClick", sel));
        else recordUnsupported(steps, warnings, line, "double_click expected a selector");
        break;
      }
      case "context_click":
      case "right_click": {
        const sel = strArg(positional, kwargs, 0, "selector");
        if (sel !== null) steps.push(makeTargetStep("rightClick", sel));
        else recordUnsupported(steps, warnings, line, `${method} expected a selector`);
        break;
      }
      case "hover":
      case "hover_on_element":
      case "hover_element": {
        const sel = strArg(positional, kwargs, 0, "selector");
        if (sel !== null) steps.push(makeTargetStep("hover", sel));
        else recordUnsupported(steps, warnings, line, `${method} expected a selector`);
        break;
      }
      case "type":
      case "update_text": {
        const sel = strArg(positional, kwargs, 0, "selector");
        const val = strArg(positional, kwargs, 1, "text", "new_value");
        if (sel !== null && val !== null) steps.push(makeTargetStep("change", sel, { value: val }));
        else recordUnsupported(steps, warnings, line, `${method} expected (selector, text)`);
        break;
      }
      case "send_keys":
      case "press_keys": {
        const sel = strArg(positional, kwargs, 0, "selector");
        const rawKeyArg = kwargs.text ?? kwargs.keys ?? positional[1] ?? "";
        const parsedStr = parseStringLiteral(rawKeyArg);
        const maybeKey = parseKeyToken(rawKeyArg);
        if (sel !== null && maybeKey !== null && (rawKeyArg.trim().startsWith("Keys.") || parsedStr === "\n" || parsedStr === "\t" || (parsedStr !== null && maybeKey.length > 1))) {
          steps.push(makeTargetStep("keyPress", sel, { key: maybeKey }));
        } else if (sel !== null && parsedStr !== null) {
          steps.push(makeTargetStep("change", sel, { value: parsedStr }));
        } else {
          recordUnsupported(steps, warnings, line, `${method} expected (selector, keys)`);
        }
        break;
      }
      case "select_option_by_text": {
        const sel = strArg(positional, kwargs, 0, "dropdown_selector", "selector");
        const text = strArg(positional, kwargs, 1, "option", "text");
        if (sel !== null && text !== null) steps.push(makeTargetStep("select", sel, { text }));
        else recordUnsupported(steps, warnings, line, "select_option_by_text expected (selector, option)");
        break;
      }
      case "select_option_by_value": {
        const sel = strArg(positional, kwargs, 0, "dropdown_selector", "selector");
        const value = strArg(positional, kwargs, 1, "option", "value");
        if (sel !== null && value !== null) steps.push(makeTargetStep("select", sel, { value }));
        else recordUnsupported(steps, warnings, line, "select_option_by_value expected (selector, value)");
        break;
      }
      case "select_option_by_index": {
        const sel = strArg(positional, kwargs, 0, "dropdown_selector", "selector");
        const index = numArg(positional, kwargs, 1, "option", "index");
        if (sel !== null && index !== null && index >= 0) steps.push(makeTargetStep("select", sel, { index: Math.trunc(index) }));
        else recordUnsupported(steps, warnings, line, "select_option_by_index expected (selector, index)");
        break;
      }
      case "check_if_unchecked":
      case "check": {
        const sel = strArg(positional, kwargs, 0, "selector");
        if (sel !== null) steps.push(makeTargetStep("check", sel));
        else recordUnsupported(steps, warnings, line, `${method} expected a selector`);
        break;
      }
      case "uncheck_if_checked":
      case "uncheck": {
        const sel = strArg(positional, kwargs, 0, "selector");
        if (sel !== null) steps.push(makeTargetStep("uncheck", sel));
        else recordUnsupported(steps, warnings, line, `${method} expected a selector`);
        break;
      }
      case "assert_text": {
        const text = strArg(positional, kwargs, 0, "text");
        const sel = strArg(positional, kwargs, 1, "selector") ?? "body";
        if (text !== null) steps.push(makeTargetStep("assertText", sel, { text }));
        else recordUnsupported(steps, warnings, line, "assert_text expected (text, selector)");
        break;
      }
      case "assert_exact_text": {
        const text = strArg(positional, kwargs, 0, "text");
        const sel = strArg(positional, kwargs, 1, "selector") ?? "body";
        if (text !== null) steps.push(makeTargetStep("assertExactText", sel, { text }));
        else recordUnsupported(steps, warnings, line, "assert_exact_text expected (text, selector)");
        break;
      }
      case "assert_element":
      case "assert_element_visible": {
        const sel = strArg(positional, kwargs, 0, "selector");
        if (sel !== null) steps.push(makeTargetStep("assertElement", sel));
        else recordUnsupported(steps, warnings, line, `${method} expected a selector`);
        break;
      }
      case "assert_title": {
        const expected = strArg(positional, kwargs, 0, "title");
        if (expected !== null) steps.push(step("assertTitle", { text: expected }));
        else recordUnsupported(steps, warnings, line, "assert_title expected a title string");
        break;
      }
      case "assert_url": {
        const url = strArg(positional, kwargs, 0, "url");
        if (url !== null) steps.push(step("assertUrl", { url }));
        else recordUnsupported(steps, warnings, line, "assert_url expected a URL string");
        break;
      }
      case "wait_for_element":
      case "wait_for_element_visible": {
        const sel = strArg(positional, kwargs, 0, "selector");
        if (sel !== null) steps.push(makeTargetStep("waitFor", sel, { visible: true }));
        else recordUnsupported(steps, warnings, line, `${method} expected a selector`);
        break;
      }
      case "wait_for_element_present": {
        const sel = strArg(positional, kwargs, 0, "selector");
        if (sel !== null) steps.push(makeTargetStep("waitFor", sel, { visible: false }));
        else recordUnsupported(steps, warnings, line, "wait_for_element_present expected a selector");
        break;
      }
      case "sleep": {
        const secs = numArg(positional, kwargs, 0, "seconds");
        if (secs !== null && secs >= 0) steps.push(step("sleep", { durationMs: Math.round(secs * 1000) }));
        else recordUnsupported(steps, warnings, line, "sleep expected numeric seconds");
        break;
      }
      case "save_screenshot": {
        const name = strArg(positional, kwargs, 0, "name", "filename") ?? "screenshot.png";
        steps.push(step("screenshot", { value: name }));
        break;
      }
      case "set_window_size": {
        const width = numArg(positional, kwargs, 0, "width");
        const height = numArg(positional, kwargs, 1, "height");
        if (width !== null && height !== null) steps.push(step("viewport", { width: Math.trunc(width), height: Math.trunc(height) }));
        else recordUnsupported(steps, warnings, line, "set_window_size expected (width, height)");
        break;
      }
      case "scroll_to_top":
        steps.push(step("scroll", { x: 0, y: 0 }));
        break;
      case "scroll_into_view": {
        const sel = strArg(positional, kwargs, 0, "selector");
        if (sel !== null) steps.push(makeTargetStep("scrollIntoView", sel));
        else recordUnsupported(steps, warnings, line, "scroll_into_view expected a selector");
        break;
      }
      case "execute_script":
      case "evaluate": {
        const script = strArg(positional, kwargs, 0, "script", "expression");
        if (script !== null) steps.push(step("evaluate", { value: script }));
        else recordUnsupported(steps, warnings, line, `${method} expected a script string`);
        break;
      }
      case "activate_cdp_mode": {
        const url = strArg(positional, kwargs, 0, "url");
        if (url !== null) steps.push(step("navigate", { url }));
        break;
      }
      default:
        recordUnsupported(steps, warnings, line, `unsupported ${isCdp ? "sb.cdp." : "SeleniumBase "}method ${method}`);
    }
  }

  return { title, steps, warnings };
}
