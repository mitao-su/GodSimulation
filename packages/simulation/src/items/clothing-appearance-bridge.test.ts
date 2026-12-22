import { describe, expect, it } from "vitest";

import {
  AgentIdSchema,
  AppearanceAfterSchema,
  EntityIdSchema,
  ItemInstanceSchema,
  OperationCallIdSchema,
  type AppearanceAfter,
} from "@god-sim/protocol";

import {
  completeClothingAppearance,
  discardClothingAppearance,
  stageClothingAppearance,
  type ClothingAppearanceState,
} from "./clothing-appearance-bridge";

const alice = AgentIdSchema.parse("alice");
const shirtId = EntityIdSchema.parse("shirt-1");
const call = OperationCallIdSchema.parse("operation-call:alice:body");

function section(prefix: string) {
  return { head: `${prefix} head`, upperBody: `${prefix} upper`, lowerBody: `${prefix} lower` };
}

function appearanceAfter(): AppearanceAfter {
  return AppearanceAfterSchema.parse({
    bodyFacts: { schemaVersion: 1, hairColor: "black" },
    appearance: {
      wornItemIds: [shirtId],
      description: {
        schemaVersion: 1,
        externallyVisible: section("visible-new"),
        internallyHidden: section("hidden-new"),
      },
    },
  });
}

function state(kind: "carried" | "worn"): ClothingAppearanceState {
  const items = [
    ItemInstanceSchema.parse({
      id: shirtId,
      definition: { definitionId: "clothing.shirt", version: "1" },
      version: 1,
      quantity: 1,
      ownership: { kind, agentId: alice },
      state: { schemaVersion: 1, arrangement: "neat" },
    }),
  ];
  return {
    items,
    agents: [
      {
        agentId: alice,
        bodyFacts: { schemaVersion: 1, hairColor: "black" },
        appearance: {
          wornItemIds: kind === "worn" ? [shirtId] : [],
          description: {
            schemaVersion: 1,
            externallyVisible: section("visible-old"),
            internallyHidden: section("hidden-old"),
          },
        },
      },
    ],
    capacityUnitsByDefinition: new Map([["clothing.shirt@1", 2]]),
    pending: new Map(),
  };
}

function input(operation: "wear" | "undress" | "adjust_clothing") {
  return {
    callId: call,
    agentId: alice,
    operation,
    itemId: shirtId,
    capacityLimit: 9,
    validate: () => true,
  };
}

describe("clothing appearance bridge", () => {
  it("stages without touching authoritative appearance or ownership", () => {
    const before = state("carried");
    const staged = stageClothingAppearance(before, call, appearanceAfter());
    expect(staged.pending.get(call)).toEqual(appearanceAfter());
    expect(staged.items).toEqual(before.items);
    expect(staged.agents).toEqual(before.agents);
    // 熔断 continue 不调用 discard，待提交快照仍在。
    expect(staged.pending.has(call)).toBe(true);
  });

  it("commits the transition and the staged appearance atomically", () => {
    const staged = stageClothingAppearance(state("carried"), call, appearanceAfter());
    const result = completeClothingAppearance(staged, input("wear"));
    expect(result.kind).toBe("completed");
    if (result.kind !== "completed") return;
    expect(result.state.items[0]!.ownership.kind).toBe("worn");
    expect(result.state.agents[0]!.appearance.description.externallyVisible).toEqual(
      section("visible-new"),
    );
    expect(result.state.agents[0]!.appearance.wornItemIds).toEqual([shirtId]);
    expect(result.state.pending.has(call)).toBe(false);
  });

  it("discards the staged appearance on domain failure and keeps authority unchanged", () => {
    const before = state("carried");
    const staged = stageClothingAppearance(before, call, appearanceAfter());
    const result = completeClothingAppearance(staged, input("undress"));
    expect(result.kind).toBe("domain_failure");
    if (result.kind !== "domain_failure") return;
    expect(result.code).toBe("item_not_worn");
    expect(result.state.items).toEqual(before.items);
    expect(result.state.agents).toEqual(before.agents);
    expect(result.state.pending.has(call)).toBe(false);
  });

  it("discards explicitly on replace/cancel without changing authority", () => {
    const before = state("worn");
    const staged = stageClothingAppearance(before, call, appearanceAfter());
    const discarded = discardClothingAppearance(staged, call);
    expect(discarded.pending.has(call)).toBe(false);
    expect(discarded.items).toEqual(before.items);
    expect(discarded.agents).toEqual(before.agents);
  });

  it("rejects a staged appearance whose wornItemIds disagree with the transferred ownership", () => {
    const base = appearanceAfter();
    const missing = AppearanceAfterSchema.parse({
      ...base,
      appearance: { ...base.appearance, wornItemIds: [] },
    });
    const extra = AppearanceAfterSchema.parse({
      ...base,
      appearance: {
        ...base.appearance,
        wornItemIds: [shirtId, EntityIdSchema.parse("other-item")],
      },
    });
    for (const mismatched of [missing, extra]) {
      const before = state("carried");
      const staged = stageClothingAppearance(before, call, mismatched);
      expect(() => completeClothingAppearance(staged, input("wear"))).toThrow(
        /Appearance wornItemIds do not match ownership/,
      );
      // 校验失败不产生状态变化：权威外观、归属与待提交快照都保持原样。
      expect(staged.items).toEqual(before.items);
      expect(staged.agents).toEqual(before.agents);
      expect(staged.pending.get(call)).toEqual(mismatched);
    }
  });

  it("rejects completion with no staged snapshot and a failed validation", () => {
    expect(() => completeClothingAppearance(state("carried"), input("wear"))).toThrow(/No staged/);
    const staged = stageClothingAppearance(state("carried"), call, appearanceAfter());
    expect(() =>
      completeClothingAppearance(staged, { ...input("wear"), validate: () => false }),
    ).toThrow(/validation failed/);
  });
});
