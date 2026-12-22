import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

import { expect, test, type Page } from "@playwright/test";

const appCss = new URL("../../apps/web/src/app/app.css", import.meta.url);

const floatingLayers = [
  ".world-map__controls",
  ".world-map__error",
  ".world-stage__errors",
  ".stale-badge",
] as const;

interface StageSize {
  readonly width: number;
  readonly height: number;
}

const defaultStageSize: StageSize = { width: 800, height: 600 };

function stageMarkup(
  includeControls: boolean,
  includeMapError: boolean,
  stageSize: StageSize,
): string {
  return `
    <div class="world-stage" style="width: ${stageSize.width}px; height: ${stageSize.height}px">
      <div class="decision-banner">
        <div class="decision-banner__copy"><strong>世界运行中</strong><span>角色正在执行程序安排的动作</span></div>
      </div>
      <div class="world-map">
        ${includeControls ? `
        <div class="world-map__controls" role="group" aria-label="地图缩放">
          <button type="button" aria-label="缩小地图"></button>
          <button type="button" aria-label="适应窗口"></button>
          <button type="button" aria-label="放大地图"></button>
        </div>` : ""}
        ${includeMapError ? `<div class="world-map__error" role="alert">地图渲染失败：WebGL 不可用</div>` : ""}
      </div>
      <div class="world-stage__errors">
        <div class="command-error" role="alert">世界命令提交失败（HTTP 500）</div>
        <div class="command-error" role="alert">世界视图协议错误：协议不匹配</div>
      </div>
      <div class="stale-badge" role="status">视图可能已过期</div>
    </div>
  `;
}

async function renderStage(
  page: Page,
  includeControls: boolean,
  includeMapError: boolean,
  extraCss = "",
  stageSize: StageSize = defaultStageSize,
): Promise<void> {
  const css = await readFile(fileURLToPath(appCss), "utf8");
  await page.setContent(
    `<style>${css}</style><style>${extraCss}</style>${stageMarkup(includeControls, includeMapError, stageSize)}`,
  );
}

async function overlappingPairs(page: Page): Promise<string[]> {
  return page.evaluate((selectors) => {
    const present = selectors
      .map((selector) => ({ selector, bounds: document.querySelector(selector)?.getBoundingClientRect() }))
      .filter((entry): entry is { selector: string; bounds: DOMRect } => entry.bounds !== undefined);
    const overlap = (left: DOMRect, right: DOMRect): boolean =>
      Math.min(left.right, right.right) - Math.max(left.left, right.left) > 1 &&
      Math.min(left.bottom, right.bottom) - Math.max(left.top, right.top) > 1;
    const pairs: string[] = [];
    for (let left = 0; left < present.length; left += 1) {
      for (let right = left + 1; right < present.length; right += 1) {
        if (overlap(present[left]!.bounds, present[right]!.bounds)) {
          pairs.push(`${present[left]!.selector} overlaps ${present[right]!.selector}`);
        }
      }
    }
    return pairs;
  }, [...floatingLayers]);
}

test("正常状态下右下浮层两两不交叠", async ({ page }) => {
  await renderStage(page, true, false);

  expect(await overlappingPairs(page)).toEqual([]);
});

test("地图渲染失败时右下浮层两两不交叠", async ({ page }) => {
  await renderStage(page, false, true);

  expect(await overlappingPairs(page)).toEqual([]);
});

test("缩放控件变高时错误栈按让位契约自动跟随", async ({ page }) => {
  await renderStage(page, true, false, ".world-stage { --stage-control-height: 80px; }");

  expect(await overlappingPairs(page)).toEqual([]);
  expect(
    await page.locator(".world-map__controls").evaluate((element) => element.getBoundingClientRect().height),
  ).toBe(80);
});

test("窄屏舞台下右下浮层两两不交叠", async ({ page }) => {
  await renderStage(
    page,
    true,
    false,
    ".world-stage { --stage-control-height: 120px; }",
    { width: 390, height: 420 },
  );

  expect(await overlappingPairs(page)).toEqual([]);
  expect(
    await page.locator(".world-map__controls").evaluate((element) => element.getBoundingClientRect().height),
  ).toBe(120);
});
