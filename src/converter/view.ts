// The Convert view: paste or load Selenium IDE, Playwright, Puppeteer / Recorder JSON,
// or Python SeleniumBase tests and convert them to seleniumbase-rs Rust or Replay JSON.

import { h } from "../shared/browser/dom.ts";
import {
  type ConvertResult,
  SOURCE_FORMATS,
  type SourceFormat,
  TARGET_FORMATS,
  type TargetFormat,
  convertScript,
  isSourceFormat,
  isTargetFormat,
} from "../shared/converter/index.ts";
import { downloadFile } from "../shared/download.ts";
import { errorText } from "../shared/guards.ts";
import { copyButton } from "../shared/pickview.ts";
import { registerView } from "../ui/registry.ts";

const FORMAT_LABELS: Readonly<Record<Exclude<SourceFormat, "auto">, string>> = {
  "selenium-ide": "Selenium IDE (.side)",
  playwright: "Playwright (JS/TS)",
  puppeteer: "Puppeteer / Recorder JSON",
  "python-sb": "Python SeleniumBase",
};

function remembered(key: string, fallback: string): string {
  try {
    return localStorage.getItem(key) ?? fallback;
  } catch {
    return fallback;
  }
}

function remember(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch {
    // storage may be unavailable
  }
}

registerView({
  id: "convert",
  title: "Convert",
  order: 50,
  render(root, ctx) {
    let sourceText = "";
    const savedSource = remembered("sbrs.conv.source", "auto");
    let sourceFormat: SourceFormat = isSourceFormat(savedSource) ? savedSource : "auto";
    const savedTarget = remembered("sbrs.conv.target", "basecase");
    let targetFormat: TargetFormat = isTargetFormat(savedTarget) ? savedTarget : "basecase";
    let fileNameHint = "";
    let result: ConvertResult | null = null;
    let convertError: string | null = null;

    const fileInput = h("input", {
      type: "file",
      accept: ".side,.json,.js,.mjs,.cjs,.ts,.mts,.py,.txt",
      class: "visually-hidden",
      "aria-label": "Choose a test script file to convert",
    });

    fileInput.addEventListener("change", () => {
      const file = fileInput.files?.[0];
      fileInput.value = "";
      if (!file) return;
      file
        .text()
        .then((text) => {
          sourceText = text;
          fileNameHint = file.name.replace(/\.[^.]+$/, "");
          convertError = null;
          ctx.notify(null);
          runConvert();
        })
        .catch((error: unknown) => {
          convertError = `Could not read ${file.name}: ${errorText(error)}`;
          result = null;
          draw();
        });
    });

    function runConvert(): void {
      ctx.notify(null);
      try {
        result = convertScript(sourceText, {
          format: sourceFormat,
          target: targetFormat,
          name: fileNameHint || undefined,
        });
        convertError = null;
      } catch (error) {
        result = null;
        convertError = errorText(error);
      }
      draw();
    }

    function draw(): void {
      const formatSelect = h(
        "select",
        { id: "conv-format" },
        SOURCE_FORMATS.map((item) =>
          h("option", { value: item.id, text: item.label, selected: item.id === sourceFormat }),
        ),
      );
      formatSelect.addEventListener("change", () => {
        if (isSourceFormat(formatSelect.value)) {
          sourceFormat = formatSelect.value;
          remember("sbrs.conv.source", sourceFormat);
          if (sourceText.trim() !== "" && result !== null) runConvert();
        }
      });

      const targetSelect = h(
        "select",
        { id: "conv-target" },
        TARGET_FORMATS.map((item) =>
          h("option", { value: item.id, text: item.label, selected: item.id === targetFormat }),
        ),
      );
      targetSelect.addEventListener("change", () => {
        if (isTargetFormat(targetSelect.value)) {
          targetFormat = targetSelect.value;
          remember("sbrs.conv.target", targetFormat);
          if (sourceText.trim() !== "" && result !== null) runConvert();
        }
      });

      const textarea = h("textarea", {
        id: "conv-source",
        rows: 7,
        placeholder: "Paste Selenium IDE .side JSON, Playwright, Puppeteer, DevTools Recorder JSON, or Python SeleniumBase code...",
        "aria-invalid": convertError ? "true" : undefined,
      });
      textarea.value = sourceText;
      textarea.addEventListener("input", () => {
        sourceText = textarea.value;
        convertError = null;
      });

      const controls = h(
        "div",
        { class: "card" },
        h("div", { class: "field" }, h("label", { for: "conv-format", text: "Source format" }), formatSelect),
        h("div", { class: "field" }, h("label", { for: "conv-target", text: "Target output" }), targetSelect),
        h("div", { class: "field-stack" }, h("label", { for: "conv-source", text: "Test script" }), textarea),
        h(
          "div",
          { class: "bar" },
          h("button", { type: "button", class: "primary", text: "Convert", onclick: runConvert }),
          h("button", { type: "button", text: "Load file", onclick: () => fileInput.click() }),
          h("button", {
            type: "button",
            text: "Clear",
            disabled: sourceText === "" && result === null && convertError === null,
            onclick: () => {
              sourceText = "";
              fileNameHint = "";
              result = null;
              convertError = null;
              ctx.notify(null);
              draw();
            },
          }),
        ),
      );

      let outputArea: Node;
      if (convertError) {
        outputArea = h("div", { class: "problems", role: "alert" }, h("span", { text: convertError }));
      } else if (result) {
        const formatName = FORMAT_LABELS[result.detectedFormat];
        const summary = `Detected ${formatName}: ${result.steps.length} step(s), ${result.warnings.length} warning(s).`;
        const warningsBox =
          result.warnings.length > 0
            ? h(
                "div",
                { class: "problems", role: "status" },
                h("strong", { text: `Warnings (${result.warnings.length})` }),
                h("ul", {}, result.warnings.map((w) => h("li", { text: w }))),
              )
            : null;
        const out = result.output;
        outputArea = h(
          "div",
          {},
          h("p", { class: "sub", role: "status", text: summary }),
          warningsBox,
          h(
            "div",
            { class: "bar" },
            copyButton(out.text, "converted code"),
            h("button", {
              type: "button",
              text: `Download ${out.filename}`,
              onclick: () => downloadFile(out),
            }),
          ),
          h("pre", {}, h("code", { text: out.text })),
        );
      } else {
        outputArea = h("p", {
          class: "empty",
          text: "Paste a script or load a .side, .json, .js, .ts, or .py file, then press Convert to generate BaseCase, pure CDP, or Replay output.",
        });
      }

      root.replaceChildren(
        fileInput,
        h("h2", { text: "Script Converter" }),
        controls,
        outputArea,
      );
    }

    draw();
  },
});
