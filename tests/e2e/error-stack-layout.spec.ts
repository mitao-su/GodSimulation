import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

import { expect, test } from "@playwright/test";

const appCss = new URL("../../apps/web/src/app/app.css", import.meta.url);

// 地图右下角缩放控件带的几何（PR #62 的 .world-map__controls）：3 个 36px 按钮 + 3px 内边距 + 1px 边框。
const controlBandCss = `
.world-map__controls {
  position: absolute;
  right: 9px;
  bottom: 9px;
  display: flex;
  padding: 3px;
  border: 1px solid #5b6254;
}
.world-map__controls button { width: 36px; height: 36px; padding: 0; border: 0; }
`;

test("错误提示栈与过期徽标不与地图右下角控件带交叠", async ({ page }) => {
  const css = await readFile(fileURLToPath(appCss), "utf8");
  await page.setContent(`
    <style>${css}</style>
    <style>${controlBandCss}</style>
    <div class="world-stage" style="width: 800px; height: 600px">
      <div class="decision-banner">
        <div class="decision-banner__copy"><strong>世界运行中</strong><span>角色正在执行程序安排的动作</span></div>
      </div>
      <div class="world-map">
        <div class="world-map__controls" role="group" aria-label="地图缩放">
          <button type="button" aria-label="缩小地图"></button>
          <button type="button" aria-label="适应窗口"></button>
          <button type="button" aria-label="放大地图"></button>
        </div>
      </div>
      <div class="world-stage__errors">
        <div class="command-error" role="alert">世界命令提交失败（HTTP 500）</div>
        <div class="command-error" role="alert">世界视图协议错误：协议不匹配</div>
      </div>
      <div class="stale-badge" role="status">视图可能已过期</div>
    </div>
  `);

  const overlaps = await page.evaluate(() => {
    const bounds = (selector: string): DOMRect => {
      const element = document.querySelector(selector);
      if (!element) throw new Error(`Missing layout region ${selector}`);
      return element.getBoundingClientRect();
    };
    const overlap = (left: DOMRect, right: DOMRect): boolean =>
      Math.min(left.right, right.right) - Math.max(left.left, right.left) > 1 &&
      Math.min(left.bottom, right.bottom) - Math.max(left.top, right.top) > 1;
    const controls = bounds(".world-map__controls");
    return {
      stack: overlap(bounds(".world-stage__errors"), controls),
      badge: overlap(bounds(".stale-badge"), controls),
    };
  });

  expect(overlaps.stack).toBe(false);
  expect(overlaps.badge).toBe(false);
});
