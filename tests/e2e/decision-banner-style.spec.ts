import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

import { expect, test } from "@playwright/test";

const appCss = new URL("../../apps/web/src/app/app.css", import.meta.url);

// 与 app.css 的 --amber / --green / --coral 对应；--error 与四种模式类名都由 DecisionReview 生成。
const modeColors = [
  ["thinking", "rgb(239, 182, 78)"],
  ["running", "rgb(89, 201, 130)"],
  ["ready_for_release", "rgb(89, 201, 130)"],
  ["technically_blocked", "rgb(239, 113, 107)"],
  ["error", "rgb(239, 113, 107)"],
] as const;

test("决策横幅图标颜色覆盖全部模式类名", async ({ page }) => {
  const css = await readFile(fileURLToPath(appCss), "utf8");
  const markup = modeColors
    .map(
      ([modifier]) => `
      <div class="decision-banner decision-banner--${modifier}">
        <svg aria-hidden="true" width="18" height="18"></svg>
        <div class="decision-banner__copy"><strong>标题</strong><span>说明</span></div>
      </div>`,
    )
    .join("");
  await page.setContent(`<style>${css}</style>${markup}`);

  const colors = await page.evaluate(
    (modifiers) =>
      Object.fromEntries(
        modifiers.map((modifier) => {
          const svg = document.querySelector(`.decision-banner--${modifier} > svg`);
          if (!svg) throw new Error(`Missing banner icon ${modifier}`);
          return [modifier, getComputedStyle(svg).color];
        }),
      ),
    modeColors.map(([modifier]) => modifier),
  );

  for (const [modifier, expected] of modeColors) {
    expect(colors[modifier], modifier).toBe(expected);
  }
});
