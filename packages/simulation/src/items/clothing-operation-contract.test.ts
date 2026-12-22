import { describe, expect, it } from "vitest";

import {
  AppearanceAfterSchema,
  EntityIdSchema,
  OperationIdSchema,
  createSimulationRulesLock,
} from "@god-sim/protocol";
import type { PluginRegistry } from "../world/plugin-registry";
import { testSimulationRulesLock } from "../testing/simulation-test-fixtures";
import { readDeclaredEffectPermissions } from "../execution/operation-permissions";
import {
  AdjustClothingOperationArgumentsSchema,
  ClothingOperationIds,
  ClothingOperationPermissions,
  WearOperationArgumentsSchema,
  buildClothingOperationManual,
  readCarryCapacityLimit,
} from "./clothing-operation-contract";

const appearanceAfter = AppearanceAfterSchema.parse({
  bodyFacts: { schemaVersion: 1 },
  appearance: {
    wornItemIds: [],
    description: {
      schemaVersion: 1,
      externallyVisible: { head: "hair", upperBody: "shirt", lowerBody: "jeans" },
      internallyHidden: { head: "none", upperBody: "none", lowerBody: "none" },
    },
  },
});

describe("clothing operation contract", () => {
  it("builds a static BODY manual whose parameters require a full appearanceAfter", () => {
    const manual = buildClothingOperationManual(
      OperationIdSchema.parse("core.wear"),
      "Wear clothing",
      "Put on one carried garment.",
      WearOperationArgumentsSchema,
      ["item_not_carried"],
    );
    expect(manual.taskSlots).toEqual(["BODY"]);
    expect(manual.target).toEqual({ kind: "none" });
    expect(manual.worldPreconditions.map((entry) => entry.failureCode)).toEqual([
      "item_not_carried",
    ]);
    expect(JSON.stringify(manual)).toContain("appearanceAfter");
    expect(JSON.stringify(manual)).not.toContain("capacity");
    // 约束 73/TODO:259：说明书自由文本不能带当前容量等运行时值；Schema strict 与 lint:policy 都不扫自由文本。
    const freeText = [
      manual.displayName,
      manual.summary,
      ...manual.worldPreconditions.map((entry) => entry.description),
    ].join(" ");
    expect(freeText).not.toContain(String(readCarryCapacityLimit(testSimulationRulesLock)));
    expect(() =>
      WearOperationArgumentsSchema.parse({ itemId: EntityIdSchema.parse("shirt-1") }),
    ).toThrow();
    expect(() =>
      AdjustClothingOperationArgumentsSchema.parse({
        itemId: EntityIdSchema.parse("shirt-1"),
        arrangement: "neat",
        appearanceAfter,
        extra: true,
      }),
    ).toThrow();
    expect(
      WearOperationArgumentsSchema.parse({
        itemId: EntityIdSchema.parse("shirt-1"),
        appearanceAfter,
      }),
    ).toMatchObject({ appearanceAfter });
  });

  it("rejects failure codes outside the closed transition catalog", () => {
    expect(() =>
      buildClothingOperationManual(
        OperationIdSchema.parse("core.wear"),
        "Wear clothing",
        "Put on one carried garment.",
        WearOperationArgumentsSchema,
        ["undeclared_failure"] as never,
      ),
    ).toThrow();
  });

  it("reads the carry capacity limit from the world-locked rules only", () => {
    expect(readCarryCapacityLimit(testSimulationRulesLock)).toBe(
      testSimulationRulesLock.rules.inventory.capacityUnits,
    );
    const changed = createSimulationRulesLock({
      ...testSimulationRulesLock.rules,
      inventory: { capacityUnits: 7 },
    });
    expect(readCarryCapacityLimit(changed)).toBe(7);
  });

  it("declares no bodyFacts write permissions for the clothing operations", () => {
    expect(ClothingOperationPermissions).toEqual([]);
    const registry = {
      getAgent: () => ({
        definition: {
          operations: ClothingOperationIds.map((operationId) => ({ operationId })),
        },
      }),
    } as unknown as PluginRegistry;
    const agent = { definitionId: "test.alice" } as never;
    for (const operationId of ClothingOperationIds) {
      expect(readDeclaredEffectPermissions(registry, agent, operationId)).toEqual([]);
    }
  });
});
