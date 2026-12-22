import { resolve } from "node:path";

import { ESLint } from "eslint";
import { describe, expect, it } from "vitest";

const projectRoot = resolve(import.meta.dirname, "..", "..");

describe("eslint ignore boundaries", () => {
  it("keeps the in-repo yule manager under the syntax gate", async () => {
    const eslint = new ESLint({ cwd: projectRoot });

    expect(await eslint.isPathIgnored("yule/doudizhu/manager.mjs")).toBe(false);
    expect(await eslint.isPathIgnored("yule/doudizhu/doudizhu.html")).toBe(true);
    expect(await eslint.isPathIgnored("yule/doudizhu/README.md")).toBe(true);
    expect(await eslint.isPathIgnored("workspace/card-table/view.mjs")).toBe(true);
  });
});
