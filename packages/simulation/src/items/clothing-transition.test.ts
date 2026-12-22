import { describe, expect, it } from "vitest";

import {
  AgentIdSchema,
  EntityIdSchema,
  ItemInstanceSchema,
  type ItemInstance,
} from "@god-sim/protocol";

import { adjustClothing, undressItem, wearItem } from "./clothing-transition";
import { carriedCapacityUnits, type ItemAppearanceRuntimeState } from "./item-appearance-state";

const alice = AgentIdSchema.parse("alice");
const shirtId = EntityIdSchema.parse("shirt-1");
const appleId = EntityIdSchema.parse("apple-stack");

function instance(id: ItemInstance["id"], kind: "carried" | "worn", quantity = 1): ItemInstance {
  return ItemInstanceSchema.parse({
    id,
    definition: { definitionId: "clothing.shirt", version: "1" },
    version: 1,
    quantity,
    ownership: { kind, agentId: alice },
    state: { schemaVersion: 1, arrangement: "neat" },
  });
}

function section(prefix: string) {
  return { head: `${prefix} head`, upperBody: `${prefix} upper`, lowerBody: `${prefix} lower` };
}

function runtime(items: readonly ItemInstance[], wornIds: string[] = []): ItemAppearanceRuntimeState {
  return {
    items,
    agents: [
      {
        agentId: alice,
        bodyFacts: { schemaVersion: 1 },
        appearance: {
          wornItemIds: wornIds.map((id) => EntityIdSchema.parse(id)),
          description: {
            schemaVersion: 1,
            externallyVisible: section("visible"),
            internallyHidden: section("hidden"),
          },
        },
      },
    ],
    capacityUnitsByDefinition: new Map([["clothing.shirt@1", 2]]),
  };
}

describe("clothing transitions", () => {
  it("wear moves carried → worn, frees capacity and keeps ids/definitions", () => {
    const before = runtime([instance(appleId, "carried", 3), instance(shirtId, "carried")]);
    const result = wearItem(before, shirtId, alice, 9);
    expect(result.kind).toBe("applied");
    if (result.kind !== "applied") return;
    expect(carriedCapacityUnits(before, alice)).toBe(8);
    expect(carriedCapacityUnits(result.state, alice)).toBe(6);
    expect(result.state.items.find((item) => item.id === shirtId)?.ownership.kind).toBe("worn");
    expect(result.state.agents[0]!.appearance.wornItemIds).toEqual([shirtId]);
    expect(result.state.items.map((item) => item.definition)).toEqual(
      before.items.map((item) => item.definition),
    );
  });

  it("undress reoccupies capacity and fails atomically when the bag is full", () => {
    const before = runtime([instance(appleId, "carried", 4), instance(shirtId, "worn")], ["shirt-1"]);
    const refused = undressItem(before, shirtId, alice, 9);
    expect(refused).toMatchObject({ kind: "domain_failure", code: "carry_capacity_full", state: before });

    const applied = undressItem(runtime([instance(shirtId, "worn")], ["shirt-1"]), shirtId, alice, 9);
    expect(applied.kind).toBe("applied");
    if (applied.kind !== "applied") return;
    expect(carriedCapacityUnits(applied.state, alice)).toBe(2);
    expect(applied.state.agents[0]!.appearance.wornItemIds).toEqual([]);
  });

  it("rejects wrong ownership and unknown items without changing state", () => {
    const before = runtime([instance(shirtId, "carried")]);
    expect(wearItem(before, EntityIdSchema.parse("missing"), alice, 9)).toMatchObject({
      kind: "domain_failure",
      code: "unknown_item",
      state: before,
    });
    expect(undressItem(before, shirtId, alice, 9)).toMatchObject({
      kind: "domain_failure",
      code: "item_not_worn",
      state: before,
    });
  });

  it("adjust_clothing changes only the instance arrangement state", () => {
    const before = runtime([instance(shirtId, "worn")], ["shirt-1"]);
    const result = adjustClothing(before, shirtId, alice, {
      schemaVersion: 1,
      arrangement: "wrinkled",
    });
    expect(result.kind).toBe("applied");
    if (result.kind !== "applied") return;
    expect(result.state.items[0]).toMatchObject({
      id: shirtId,
      definition: before.items[0]!.definition,
      state: { schemaVersion: 1, arrangement: "wrinkled" },
    });
    expect(result.state.agents).toEqual(before.agents);
    expect(() =>
      adjustClothing(before, shirtId, alice, { schemaVersion: 2, arrangement: "x" } as never),
    ).toThrow();
  });

  it("rejects adjusting a garment worn by another agent", () => {
    const bob = AgentIdSchema.parse("bob");
    const base = runtime([], []);
    const before = {
      ...base,
      items: [
        ItemInstanceSchema.parse({
          ...instance(shirtId, "worn"),
          ownership: { kind: "worn", agentId: bob },
        }),
      ],
      agents: [
        base.agents[0]!,
        {
          ...base.agents[0]!,
          agentId: bob,
          appearance: {
            ...base.agents[0]!.appearance,
            wornItemIds: [shirtId],
          },
        },
      ],
    };
    expect(
      adjustClothing(before, shirtId, alice, { schemaVersion: 1, arrangement: "wrinkled" }),
    ).toMatchObject({ kind: "domain_failure", code: "item_not_worn", state: before });
  });
});
