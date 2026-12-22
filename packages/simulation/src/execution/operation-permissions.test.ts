import { describe, expect, it } from "vitest";

import type { PluginRegistry } from "../world/plugin-registry";
import { simulationTestWorld, testPluginRegistry } from "../testing/simulation-test-fixtures";
import { readDeclaredEffectPermissions } from "./operation-permissions";

describe("readDeclaredEffectPermissions", () => {
  const agent = simulationTestWorld().agents.get("alice" as never)!;

  it("returns no permissions when the agent definition declares none", () => {
    expect(readDeclaredEffectPermissions(testPluginRegistry, agent)).toEqual([]);
  });

  it("reads permissions only from mounted operation declarations", () => {
    const registry = {
      getAgent: () => ({
        definition: {
          operations: [
            { operationId: "core.wait", permissions: ["body_facts_write"] },
            { operationId: "core.think", permissions: [] },
          ],
        },
      }),
    } as unknown as PluginRegistry;
    expect(readDeclaredEffectPermissions(registry, agent)).toEqual(["body_facts_write"]);
  });

  it("rejects an unknown permission value on the declaration side", () => {
    const registry = {
      getAgent: () => ({
        definition: {
          operations: [{ operationId: "core.wait", permissions: ["everything"] }],
        },
      }),
    } as unknown as PluginRegistry;
    expect(() => readDeclaredEffectPermissions(registry, agent)).toThrow();
  });
});
