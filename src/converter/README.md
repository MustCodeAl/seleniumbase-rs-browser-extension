# converter

In-browser converter translating Selenium IDE (`.side`), Playwright (JS/TS),
Puppeteer / Chrome DevTools Recorder JSON, and Python SeleniumBase scripts into
`Step[]` (`src/shared/steps.ts`) and `seleniumbase-rs` code (`src/shared/codegen/`).

## Files

- `feature.json` enables `background.ts` and `view.ts`.
- `background.ts` registers `converter/convert` in the background router.
- `view.ts` registers the `Convert` tab in `src/ui/registry.ts`.
- `src/shared/converter/` contains format auto-detection and the four parsers.
