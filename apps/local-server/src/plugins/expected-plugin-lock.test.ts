import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { compareStableIds } from "@god-sim/protocol";

import { buildExpectedPluginLock } from "./expected-plugin-lock";

describe("buildExpectedPluginLock", () => {
  it("sorts plugin entries by stable code-unit order independent of locale", async () => {
    const directory = await mkdtemp(join(tmpdir(), "god-sim-expected-lock-"));
    const pluginIds = ["Zebra", "apple", "Beta", "banana"];
    try {
      const descriptors = [];
      for (const pluginId of pluginIds) {
        const pluginDirectory = join(directory, pluginId);
        const entryPath = join(pluginDirectory, "dist", "index.js");
        const manifestPath = join(pluginDirectory, "plugin.json");
        await mkdir(join(pluginDirectory, "dist"), { recursive: true });
        await writeFile(
          manifestPath,
          JSON.stringify({
            id: pluginId,
            version: "1.0.0",
            stateVersion: 1,
            entry: "./dist/index.js",
          }),
          "utf8",
        );
        await writeFile(entryPath, `export const id = "${pluginId}";\n`, "utf8");
        descriptors.push({ manifestPath, entryPath });
      }

      const stableOrder = [...pluginIds].sort(compareStableIds);
      // 夹具必须真的能区分两种排序，否则用例退化成空断言。
      expect([...pluginIds].sort((left, right) => left.localeCompare(right, "zh-CN"))).not.toEqual(
        stableOrder,
      );

      const lock = await buildExpectedPluginLock(descriptors);
      expect(lock.entries.map((entry) => entry.pluginId)).toEqual(stableOrder);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("rejects an entry path that differs from the plugin manifest", async () => {
    const directory = await mkdtemp(join(tmpdir(), "god-sim-expected-lock-"));
    const manifestPath = join(directory, "plugin.json");
    const suppliedEntryPath = join(directory, "src", "index.ts");
    try {
      await mkdir(join(directory, "src"), { recursive: true });
      await writeFile(
        manifestPath,
        JSON.stringify({
          schemaVersion: 1,
          id: "test.plugin",
          version: "0.1.0",
          stateVersion: 1,
          engineApiVersion: 1,
          entry: "./dist/index.js",
          objectDefinitionIds: [],
          agentDefinitionIds: [],
        }),
        "utf8",
      );
      await writeFile(suppliedEntryPath, "export default {};\n", "utf8");

      await expect(
        buildExpectedPluginLock([{ manifestPath, entryPath: suppliedEntryPath }]),
      ).rejects.toThrow(/manifest entry/i);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});
