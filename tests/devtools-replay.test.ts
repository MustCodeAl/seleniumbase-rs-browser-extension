import { describe, expect, test } from "bun:test";
import { type InspectedWindowLike, plugins, replaySteps } from "../src/devtools-recorder/devtools.ts";
import { type Step, step, targetOf } from "../src/shared/steps.ts";
import { installDom } from "./dom.ts";

function createHappyDomInspectedWindow(page: ReturnType<typeof installDom>): InspectedWindowLike {
  // happy-dom's Window exposes `eval` on the isolated browser window context.
  const winEval = (page.window as unknown as { eval: (code: string) => unknown })["eval"];
  return {
    eval(expression, callback) {
      try {
        const result = winEval.call(page.window, expression);
        callback?.(result, undefined);
        return result;
      } catch (error) {
        const description = error instanceof Error ? error.message : String(error);
        callback?.(undefined, { isError: true, description });
        return undefined;
      }
    },
  };
}

describe("devtools recorder replay()", () => {
  test("replays full @puppeteer/replay flow with DOM polling and assertions", async () => {
    const page = installDom(`
      <title>Demo Store</title>
      <form>
        <input id="email" type="text" />
        <select id="plan">
          <option value="free">Free</option>
          <option value="pro">Pro</option>
        </select>
        <input id="agree" type="checkbox" />
        <button id="submit" type="button">Sign In</button>
        <div id="status" style="width: 120px; height: 24px;">Idle</div>
      </form>
    `);
    try {
      page.document.title = "Demo Store";
      // Give elements non-zero bounding rect in happy-dom for visibility polling checks.
      const statusEl = page.$("#status");
      Object.defineProperty(statusEl, "getBoundingClientRect", {
        value: () => ({ width: 120, height: 24, top: 0, left: 0, bottom: 24, right: 120 }),
      });

      const events: string[] = [];
      page.$("#submit").addEventListener("click", () => events.push("click"));
      page.$("#submit").addEventListener("dblclick", () => events.push("dblclick"));
      page.$("#submit").addEventListener("mouseover", () => events.push("hover"));
      page.$("#email").addEventListener("keydown", (ev: Event) => {
        const kev = ev as KeyboardEvent;
        events.push(`key:${kev.key}`);
      });

      const scrolledTo: Array<[number, number]> = [];
      (page.window as unknown as { scrollTo: (x: number, y: number) => void }).scrollTo = (x: number, y: number) => {
        scrolledTo.push([x, y]);
      };

      const win = createHappyDomInspectedWindow(page);
      const steps: Step[] = [
        step("change", { target: targetOf("#email"), value: "alice@example.com" }),
        step("select", { target: targetOf("#plan"), text: "Pro" }),
        step("check", { target: targetOf("#agree") }),
        step("hover", { target: targetOf("#submit") }),
        step("click", { target: targetOf("#submit") }),
        step("doubleClick", { target: targetOf("#submit") }),
        step("keyPress", { target: targetOf("#email"), key: "Enter" }),
        step("scroll", { x: 0, y: 240 }),
        step("scrollIntoView", { target: targetOf("#status") }),
        step("waitFor", { target: targetOf("#status"), visible: true }),
        step("assertElement", { target: targetOf("#status") }),
        step("assertText", { target: targetOf("#status"), text: "Idle" }),
        step("assertTitle", { text: "Demo Store" }),
        step("assertUrl", { url: "127.0.0.1" }),
        step("sleep", { durationMs: 5 }),
        step("screenshot", {}),
        step("evaluate", { value: "document.querySelector('#status').textContent = 'Done'" }),
        step("assertText", { target: targetOf("#status"), text: "Done" }),
        step("uncheck", { target: targetOf("#agree") }),
      ];

      await replaySteps(steps, { win, timeoutMs: 500, pollIntervalMs: 10 });

      expect((page.$("#email") as HTMLInputElement).value).toBe("alice@example.com");
      expect((page.$("#plan") as HTMLSelectElement).value).toBe("pro");
      expect((page.$("#agree") as HTMLInputElement).checked).toBe(false);
      expect(events).toEqual(["hover", "click", "click", "dblclick", "key:Enter"]);
      expect(scrolledTo).toEqual([[0, 240]]);
      expect(page.$("#status").textContent).toBe("Done");
    } finally {
      page.restore();
    }
  });

  test("plugin.replay translates @puppeteer/replay JSON and waits via polling when elements appear asynchronously", async () => {
    const page = installDom(`<div id="app"></div>`);
    try {
      const baseWin = createHappyDomInspectedWindow(page);
      let evalCount = 0;
      const win: InspectedWindowLike = {
        eval(expression, callback) {
          evalCount += 1;
          if (evalCount === 3 && !page.document.querySelector("#late-btn")) {
            const btn = page.document.createElement("button");
            btn.id = "late-btn";
            btn.textContent = "Ready";
            btn.addEventListener("click", () => {
              btn.setAttribute("data-clicked", "yes");
            });
            Object.defineProperty(btn, "getBoundingClientRect", {
              value: () => ({ width: 80, height: 28, top: 0, left: 0, bottom: 28, right: 80 }),
            });
            page.$("#app").appendChild(btn);
          }
          return baseWin["eval"](expression, callback);
        },
      };

      await plugins.cdp.replay?.(
        {
          title: "Async Flow",
          steps: [
            { type: "waitForElement", selectors: [["#late-btn"]] },
            { type: "click", target: "main", selectors: [["#late-btn"]], offsetX: 1, offsetY: 1 },
          ],
        },
        { win, timeoutMs: 800, pollIntervalMs: 5 },
      );

      expect(evalCount).toBeGreaterThanOrEqual(3);
      expect(page.$("#late-btn").getAttribute("data-clicked")).toBe("yes");
    } finally {
      page.restore();
    }
  });

  test("replay fails loudly with clear error when assertion or waitFor times out", async () => {
    const page = installDom(`<div id="banner">Loading...</div>`);
    try {
      const win = createHappyDomInspectedWindow(page);
      await expect(
        replaySteps(
          [step("assertText", { target: targetOf("#banner"), text: "Complete" })],
          { win, timeoutMs: 60, pollIntervalMs: 10 },
        ),
      ).rejects.toThrow("Assertion failed");

      await expect(
        replaySteps(
          [{ type: "assertVisible", target: targetOf("#missing") } as unknown as Step],
          { win, timeoutMs: 60, pollIntervalMs: 10 },
        ),
      ).rejects.toThrow("Timed out waiting");
    } finally {
      page.restore();
    }
  });
});
