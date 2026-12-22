import { describe, expect, it } from "vitest";

import type { PluginRegistry } from "../world/plugin-registry";
import { simulationTestWorld, testPluginRegistry } from "../testing/simulation-test-fixtures";
import { readDeclaredEffectPermissions } from "./operation-permissions";

describe("readDeclaredEffectPermissions", () => {
  const agent = simulationTestWorld().agents.get("alice" as never)!;

  it("returns no permissions when the owning operation declares none", () => {
    expect(readDeclaredEffectPermissions(testPluginRegistry, agent, "core.move")).toEqual([]);
  });

  it("reads permissions only from the specified operation declaration", () => {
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
    expect(readDeclaredEffectPermissions(registry, agent, "core.wait")).toEqual([
      "body_facts_write",
    ]);
    expect(readDeclaredEffectPermissions(registry, agent, "core.think")).toEqual([]);
  });

  it("rejects an unknown permission value on the declaration side", () => {
    const registry = {
      getAgent: () => ({
        definition: {
          operations: [{ operationId: "core.wait", permissions: ["everything"] }],
        },
      }),
    } as unknown as PluginRegistry;
    expect(() => readDeclaredEffectPermissions(registry, agent, "core.wait")).toThrow();
  });

  it("rejects an operation that is not mounted on the agent definition", () => {
    expect(() =>
      readDeclaredEffectPermissions(testPluginRegistry, agent, "core.unmounted"),
    ).toThrow(/not mounted/);
  });
});
