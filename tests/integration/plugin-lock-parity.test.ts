import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { buildExpectedPluginLock } from "../../apps/local-server/src/plugins/expected-plugin-lock";
import { buildPluginLock } from "../../apps/simulation-worker/src/runtime/plugin-lock";

const pluginIds = ["a-b", "a.b", "home-objects", "spatial-objects", "a.1", "a-1"] as const;

async function descriptor(directory: string, pluginId: string) {
  const pluginDirectory = join(directory, pluginId);
  await mkdir(pluginDirectory, { recursive: true });
  const manifestPath = join(pluginDirectory, "plugin.json");
  const entryPath = join(pluginDirectory, "index.js");
  await writeFile(
    manifestPath,
    JSON.stringify({
      schemaVersion: 1,
      id: pluginId,
      version: "0.1.0",
      stateVersion: 1,
      engineApiVersion: 1,
      entry: "./index.js",
      objectDefinitionIds: [],
      agentDefinitionIds: [],
    }),
    "utf8",
  );
  await writeFile(entryPath, `export default { id: ${JSON.stringify(pluginId)} };\n`, "utf8");
  return { manifestPath, entryPath };
}

/** host 与 worker 各自算锁，再由 worker 比对 host 传入的 expectedLock.hash。 */
describe("plugin lock parity", () => {
  it("builds the same lock hash on both sides of the process boundary", async () => {
    const directory = await mkdtemp(join(tmpdir(), "god-sim-plugin-lock-parity-"));
    try {
      const descriptors = await Promise.all(
        pluginIds.map((pluginId) => descriptor(directory, pluginId)),
      );
      const [expected, actual] = await Promise.all([
        buildExpectedPluginLock(descriptors),
        buildPluginLock(descriptors),
      ]);

      expect(actual).toEqual(expected);
      expect(actual.hash).toBe(expected.hash);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});
