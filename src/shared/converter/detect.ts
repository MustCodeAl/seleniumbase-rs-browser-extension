// Automatic format detection for pasted or uploaded test scripts.

import { isRecord } from "../guards.ts";
import type { DetectedFormat } from "./types.ts";

/** Infers the source script format from JSON shape or framework API markers. */
export function detectFormat(source: string): DetectedFormat {
  const trimmed = source.trim();
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (isRecord(parsed)) {
        if (Array.isArray(parsed.tests) || Array.isArray(parsed.commands)) return "selenium-ide";
        if (Array.isArray(parsed.steps)) return "puppeteer";
      } else if (Array.isArray(parsed) && parsed.length > 0 && isRecord(parsed[0]) && "command" in parsed[0]) {
        return "selenium-ide";
      }
    } catch {
      // Fall through to text heuristics when braces are JS code blocks.
    }
  }

  let pyScore = 0;
  let pwScore = 0;
  let pupScore = 0;

  if (/\b(?:from\s+seleniumbase\b|class\s+\w+\s*\(\s*BaseCase\s*\)|def\s+test_\w+|with\s+SB\s*\()/m.test(trimmed)) pyScore += 5;
  if (/\b(?:self|sb)\.(?:cdp\.)?(?:open|click|double_click|update_text|press_keys|assert_text|assert_exact_text|assert_element|assert_title|wait_for_element|save_screenshot|select_option_by_\w+|check_if_unchecked|uncheck_if_checked|sleep)\s*\(/m.test(trimmed)) {
    pyScore += 4;
  }

  if (/from\s+['"]@playwright\/test['"]|require\(\s*['"]@playwright\/test['"]\s*\)|from\s+['"]playwright['"]/m.test(trimmed)) pwScore += 5;
  if (/\bpage\.(?:fill|locator|getByRole|getByText|getByLabel|getByPlaceholder|getByTestId|selectOption|waitForTimeout|waitForLoadState|check|uncheck|dblclick|press)\s*\(/m.test(trimmed)) {
    pwScore += 4;
  }
  if (/\bexpect\s*\(/m.test(trimmed)) pwScore += 3;

  if (/require\(\s*['"]puppeteer['"]\s*\)|from\s+['"]puppeteer['"]|\bpuppeteer\.launch\s*\(/m.test(trimmed)) pupScore += 5;
  if (/\bpage\.(?:waitForNavigation|select|setViewport)\s*\(|\bpage\.keyboard\.press\s*\(/m.test(trimmed)) pupScore += 3;
  if (/\bpage\.type\s*\(/m.test(trimmed) && !/\bpage\.fill\s*\(/.test(trimmed)) pupScore += 2;

  if (pyScore >= pwScore && pyScore >= pupScore && pyScore > 0) return "python-sb";
  if (pupScore > pwScore && pupScore > 0) return "puppeteer";
  return "playwright";
}
