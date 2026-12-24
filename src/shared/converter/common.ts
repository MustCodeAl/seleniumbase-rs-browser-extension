// Shared parsing helpers for the in-browser test script converters.

import { cssEscape, cssString, xpathLiteral } from "../escape.ts";
import { CDP_KEYS } from "../codegen/common.ts";
import { type Step, step, targetOf } from "../steps.ts";

export interface SourceStatement {
  line: number;
  text: string;
}

const KEY_ALIASES: Readonly<Record<string, string>> = {
  enter: "Enter",
  return: "Enter",
  tab: "Tab",
  esc: "Escape",
  escape: "Escape",
  backspace: "Backspace",
  delete: "Delete",
  del: "Delete",
  up: "ArrowUp",
  arrowup: "ArrowUp",
  down: "ArrowDown",
  arrowdown: "ArrowDown",
  left: "ArrowLeft",
  arrowleft: "ArrowLeft",
  right: "ArrowRight",
  arrowright: "ArrowRight",
  home: "Home",
  end: "End",
  pageup: "PageUp",
  page_up: "PageUp",
  pagedown: "PageDown",
  page_down: "PageDown",
};

/** Normalizes a key name (e.g. `Keys.ENTER`, `${KEY_ENTER}`, `"Enter"`, `"\n"`) into a step key. */
export function normalizeKeyName(raw: string): string | null {
  const trimmed = raw.trim();
  if (trimmed === "\n" || trimmed === "\\n") return "Enter";
  if (trimmed === "\t" || trimmed === "\\t") return "Tab";
  const sideMatch = /^\$\{KEY_([A-Z0-9_]+)\}$/i.exec(trimmed);
  if (sideMatch?.[1]) {
    const mapped = KEY_ALIASES[sideMatch[1].toLowerCase()];
    if (mapped) return mapped;
  }
  const pyKeyMatch = /^Keys\.([A-Z0-9_]+)$/i.exec(trimmed);
  if (pyKeyMatch?.[1]) {
    const mapped = KEY_ALIASES[pyKeyMatch[1].toLowerCase()];
    if (mapped) return mapped;
  }
  if (CDP_KEYS.has(trimmed)) return trimmed;
  const alias = KEY_ALIASES[trimmed.toLowerCase()];
  if (alias) return alias;
  if (Array.from(trimmed).length === 1) return trimmed;
  return null;
}

/** Unquotes a JS/TS/Python string literal (`'...'`, `"..."`, `` `...` ``, `r"..."`). */
export function parseStringLiteral(raw: string): string | null {
  let s = raw.trim();
  let isRaw = false;
  if (/^[rfubRFUB]{1,2}(?:"""|'''|"|')/.test(s)) {
    const prefixMatch = /^([rfubRFUB]{1,2})("""|'''|"|')/.exec(s);
    if (prefixMatch?.[1]?.toLowerCase().includes("f") && s.includes("{")) {
      return null;
    }
    if (prefixMatch?.[1]?.toLowerCase().includes("r")) isRaw = true;
    s = s.slice(prefixMatch?.[1]?.length ?? 0);
  }
  if (s.startsWith('"""') && s.endsWith('"""') && s.length >= 6) {
    return s.slice(3, -3);
  }
  if (s.startsWith("'''") && s.endsWith("'''") && s.length >= 6) {
    return s.slice(3, -3);
  }
  const quote = s[0];
  if ((quote !== '"' && quote !== "'" && quote !== "`") || s.length < 2 || s[s.length - 1] !== quote) {
    return null;
  }
  if (quote === "`" && s.includes("${")) return null;
  const inner = s.slice(1, -1);
  if (isRaw) return inner;
  let out = "";
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (ch !== "\\" || i + 1 >= inner.length) {
      out += ch;
      continue;
    }
    const next = inner[i + 1];
    i += 1;
    switch (next) {
      case "n":
        out += "\n";
        break;
      case "r":
        out += "\r";
        break;
      case "t":
        out += "\t";
        break;
      case "\\":
        out += "\\";
        break;
      case "'":
        out += "'";
        break;
      case '"':
        out += '"';
        break;
      case "`":
        out += "`";
        break;
      default:
        out += next;
    }
  }
  return out;
}

export function parseNumberLiteral(raw: string): number | null {
  const trimmed = raw.trim();
  if (!/^-?\d+(?:\.\d+)?$/.test(trimmed)) return null;
  const value = Number(trimmed);
  return Number.isFinite(value) ? value : null;
}

/** Splits comma-separated call arguments at top level, respecting quotes and nested brackets. */
export function splitTopLevelArgs(text: string): string[] {
  const args: string[] = [];
  let current = "";
  let depthParen = 0;
  let depthBracket = 0;
  let depthBrace = 0;
  let quote: string | null = null;
  let escaped = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i] ?? "";
    if (quote !== null) {
      current += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === "(") depthParen += 1;
    else if (ch === ")") depthParen = Math.max(0, depthParen - 1);
    else if (ch === "[") depthBracket += 1;
    else if (ch === "]") depthBracket = Math.max(0, depthBracket - 1);
    else if (ch === "{") depthBrace += 1;
    else if (ch === "}") depthBrace = Math.max(0, depthBrace - 1);
    else if (ch === "," && depthParen === 0 && depthBracket === 0 && depthBrace === 0) {
      if (current.trim() !== "") args.push(current.trim());
      current = "";
      continue;
    }
    current += ch;
  }
  if (current.trim() !== "") args.push(current.trim());
  return args;
}

/** Parses simple `{ key: value, ... }` object literals into raw value tokens. */
export function parseObjectLiteral(raw: string): Record<string, string> | null {
  const trimmed = raw.trim();
  if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) return null;
  const inner = trimmed.slice(1, -1).trim();
  if (!inner) return {};
  const result: Record<string, string> = {};
  for (const pair of splitTopLevelArgs(inner)) {
    const colon = findTopLevelChar(pair, ":");
    if (colon === -1) continue;
    const rawKey = pair.slice(0, colon).trim();
    const key = parseStringLiteral(rawKey) ?? rawKey;
    const val = pair.slice(colon + 1).trim();
    if (key) result[key] = val;
  }
  return result;
}

/** Splits Python call arguments into positional args and `kw=val` entries. */
export function splitPythonArgs(argsText: string): { positional: string[]; kwargs: Record<string, string> } {
  const positional: string[] = [];
  const kwargs: Record<string, string> = {};
  for (const part of splitTopLevelArgs(argsText)) {
    const eq = findTopLevelChar(part, "=");
    if (eq > 0 && part[eq - 1] !== "!" && part[eq - 1] !== "=" && part[eq + 1] !== "=") {
      const key = part.slice(0, eq).trim();
      const val = part.slice(eq + 1).trim();
      if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
        kwargs[key] = val;
        continue;
      }
    }
    positional.push(part);
  }
  return { positional, kwargs };
}

function findTopLevelChar(text: string, target: string): number {
  let depthParen = 0;
  let depthBracket = 0;
  let depthBrace = 0;
  let quote: string | null = null;
  let escaped = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i] ?? "";
    if (quote !== null) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      quote = ch;
      continue;
    }
    if (ch === "(") depthParen += 1;
    else if (ch === ")") depthParen = Math.max(0, depthParen - 1);
    else if (ch === "[") depthBracket += 1;
    else if (ch === "]") depthBracket = Math.max(0, depthBracket - 1);
    else if (ch === "{") depthBrace += 1;
    else if (ch === "}") depthBrace = Math.max(0, depthBrace - 1);
    else if (ch === target && depthParen === 0 && depthBracket === 0 && depthBrace === 0) return i;
  }
  return -1;
}

/** Finds the matching closing `)` for the `(` at `openIndex`, respecting strings and nesting. */
export function findMatchingParen(text: string, openIndex: number): number {
  let depth = 0;
  let quote: string | null = null;
  let escaped = false;
  for (let i = openIndex; i < text.length; i++) {
    const ch = text[i] ?? "";
    if (quote !== null) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      quote = ch;
      continue;
    }
    if (ch === "(") depth += 1;
    else if (ch === ")") {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/** Groups multiline calls into logical statements with 1-based starting line numbers. */
export function splitStatements(source: string, style: "js" | "python"): SourceStatement[] {
  const lines = source.split(/\r?\n/);
  const out: SourceStatement[] = [];
  let buffer = "";
  let startLine = 1;
  let parenBalance = 0;
  let inBlockComment = false;

  const flush = () => {
    const trimmed = buffer.trim();
    if (trimmed) out.push({ line: startLine, text: trimmed });
    buffer = "";
    parenBalance = 0;
  };

  for (let idx = 0; idx < lines.length; idx++) {
    let rawLine = lines[idx] ?? "";
    if (style === "js") {
      if (inBlockComment) {
        const end = rawLine.indexOf("*/");
        if (end === -1) continue;
        rawLine = rawLine.slice(end + 2);
        inBlockComment = false;
      }
      const startComment = rawLine.indexOf("/*");
      if (startComment !== -1 && !isInsideQuotes(rawLine, startComment)) {
        const endComment = rawLine.indexOf("*/", startComment + 2);
        if (endComment === -1) {
          rawLine = rawLine.slice(0, startComment);
          inBlockComment = true;
        } else {
          rawLine = rawLine.slice(0, startComment) + rawLine.slice(endComment + 2);
        }
      }
    }
    const stripped = stripTrailingComment(rawLine, style).trim();
    if (!stripped) {
      if (buffer && parenBalance <= 0) flush();
      continue;
    }
    if (!buffer) startLine = idx + 1;
    buffer = buffer ? `${buffer} ${stripped}` : stripped;
    parenBalance += parenDelta(stripped);
    const isJsBlockHeader = style === "js" && /(?:=>|\))\s*\{\s*$/.test(stripped);
    if (isJsBlockHeader || (parenBalance <= 0 && !stripped.endsWith("."))) {
      flush();
    }
  }
  if (buffer) flush();
  return out;
}

function isInsideQuotes(line: string, index: number): boolean {
  let quote: string | null = null;
  let escaped = false;
  for (let i = 0; i < index; i++) {
    const ch = line[i] ?? "";
    if (quote !== null) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === quote) quote = null;
    } else if (ch === "'" || ch === '"' || ch === "`") {
      quote = ch;
    }
  }
  return quote !== null;
}

function stripTrailingComment(line: string, style: "js" | "python"): string {
  const marker = style === "js" ? "//" : "#";
  let quote: string | null = null;
  let escaped = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i] ?? "";
    if (quote !== null) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      quote = ch;
      continue;
    }
    if (style === "js" && ch === "/" && line[i + 1] === "/") return line.slice(0, i);
    if (style === "python" && ch === marker) return line.slice(0, i);
  }
  return line;
}

function parenDelta(text: string): number {
  let delta = 0;
  let quote: string | null = null;
  let escaped = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i] ?? "";
    if (quote !== null) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") quote = ch;
    else if (ch === "(" || ch === "[") delta += 1;
    else if (ch === ")" || ch === "]") delta -= 1;
  }
  return delta;
}

/** Converts Selenium IDE target prefixes (`id=`, `css=`, `name=`, `xpath=`, `linkText=`) into seleniumbase-rs selectors. */
export function convertSideTarget(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith("id=")) {
    const id = trimmed.slice(3);
    return /^[A-Za-z_][A-Za-z0-9_-]*$/.test(id) ? `#${cssEscape(id)}` : `[id=${cssString(id)}]`;
  }
  if (trimmed.startsWith("css=")) return trimmed.slice(4);
  if (trimmed.startsWith("name=")) return `[name=${cssString(trimmed.slice(5))}]`;
  if (trimmed.startsWith("xpath=")) return trimmed.slice(6);
  if (trimmed.startsWith("linkText=")) return `link=${trimmed.slice(9)}`;
  if (trimmed.startsWith("partialLinkText=")) return `partial_link=${trimmed.slice(16)}`;
  if (trimmed.startsWith("link=")) return trimmed;
  return trimmed;
}

export function roleSelector(role: string, name?: string, exact = false): string {
  const r = xpathLiteral(role.toLowerCase());
  const baseTag =
    role === "button"
      ? `(@role=${r} or self::button or (self::input and (@type="button" or @type="submit" or @type="reset")))`
      : role === "link"
        ? `(@role=${r} or self::a[@href])`
        : role === "textbox"
          ? `(@role=${r} or self::textarea or (self::input and (not(@type) or @type="text" or @type="email" or @type="search" or @type="url" or @type="tel" or @type="password")))`
          : role === "checkbox"
            ? `(@role=${r} or (self::input and @type="checkbox"))`
            : role === "radio"
              ? `(@role=${r} or (self::input and @type="radio"))`
              : role === "combobox"
                ? `(@role=${r} or self::select)`
                : `@role=${r}`;
  if (!name) return `//*[${baseTag}]`;
  const lit = xpathLiteral(name);
  const nameMatch = exact
    ? `(@aria-label=${lit} or normalize-space(.)=${lit} or @value=${lit})`
    : `(contains(@aria-label, ${lit}) or contains(normalize-space(.), ${lit}) or contains(@value, ${lit}))`;
  return `//*[${baseTag} and ${nameMatch}]`;
}

export function textSelector(text: string, exact = false): string {
  const lit = xpathLiteral(text);
  return exact ? `//*[normalize-space(.)=${lit}]` : `//*[contains(normalize-space(.), ${lit})]`;
}

export function labelSelector(label: string, exact = false): string {
  const lit = xpathLiteral(label);
  if (exact) {
    return `//*[@aria-label=${lit} or @id=(//label[normalize-space(.)=${lit}]/@for)]`;
  }
  return `//*[contains(@aria-label, ${lit}) or @id=(//label[contains(normalize-space(.), ${lit})]/@for)]`;
}

export function recordUnsupported(
  steps: Step[],
  warnings: string[],
  line: number,
  reason: string,
): void {
  const msg = `Line ${line}: ${reason}`;
  warnings.push(msg);
  steps.push(step("unsupported", { description: msg }));
}

export function makeTargetStep(
  type: Step["type"],
  selector: string,
  extra: Partial<Omit<Step, "type" | "target">> = {},
): Step {
  return step(type, { target: targetOf(selector), ...extra });
}
