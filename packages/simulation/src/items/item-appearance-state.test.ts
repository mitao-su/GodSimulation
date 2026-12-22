import { describe, expect, it } from "vitest";

import {
  AgentIdSchema,
  EntityIdSchema,
  ItemInstanceSchema,
  type AgentBodyFactsSnapshot,
  type ItemInstance,
} from "@god-sim/protocol";

import {
  assertItemAppearanceInvariants,
  carriedCapacityUnits,
  createItemAppearanceSerializationPort,
  toPublicAppearanceProjection,
  type ItemAppearanceRuntimeState,
} from "./item-appearance-state";

const alice = AgentIdSchema.parse("alice");

function item(
  id: string,
  ownership: "carried" | "worn",
  quantity: number,
  definitionId = "item.apple",
): ItemInstance {
  return ItemInstanceSchema.parse({
    id,
    definition: { definitionId, version: "1" },
    version: 1,
    quantity,
    ownership: { kind: ownership, agentId: alice },
    state: {},
  });
}

function agent(wornItemIds: string[]): AgentBodyFactsSnapshot {
  return {
    agentId: alice,
    bodyFacts: { schemaVersion: 1 },
    appearance: {
      wornItemIds: wornItemIds.map((id) => EntityIdSchema.parse(id)),
      description: {
        schemaVersion: 1,
        externallyVisible: { head: "short hair", upperBody: "jacket", lowerBody: "jeans" },
        internallyHidden: { head: "none", upperBody: "undershirt", lowerBody: "none" },
      },
    },
  };
}

function state(
  items: readonly ItemInstance[],
  wornItemIds: string[] = [],
  capacityUnitsByDefinition: ReadonlyMap<string, number> = new Map([["item.apple@1", 2]]),
): ItemAppearanceRuntimeState {
  return { items, agents: [agent(wornItemIds)], capacityUnitsByDefinition };
}

describe("item appearance runtime state", () => {
  it("computes integer capacity as single-unit times quantity and excludes worn items", () => {
    const runtime = state(
      [item("apple-stack", "carried", 3), item("shirt", "worn", 1)],
      ["shirt"],
    );
    expect(carriedCapacityUnits(runtime, alice)).toBe(6);
    expect(() => assertItemAppearanceInvariants(runtime, 9)).not.toThrow();
    expect(() => assertItemAppearanceInvariants(runtime, 5)).toThrow(/capacity exceeds/);
  });

  it("derives capacity from current declarations rather than persisted instance values", () => {
    const runtime = state([item("apple-stack", "carried", 3)], [], new Map([["item.apple@1", 3]]));
    expect(carriedCapacityUnits(runtime, alice)).toBe(9);
    expect(() =>
      carriedCapacityUnits(state([item("unknown", "carried", 1, "item.unknown")]), alice),
    ).toThrow(/Unknown item definition/);
  });

  it("rejects inconsistent wornItemIds and duplicate instance ids", () => {
    expect(() =>
      assertItemAppearanceInvariants(state([item("shirt", "worn", 1)], ["other-shirt"]), 9),
    ).toThrow(/do not match ownership/);
    expect(() =>
      assertItemAppearanceInvariants(state([item("apple", "carried", 1), item("apple", "carried", 1)]), 9),
    ).toThrow(/Duplicate/);
  });

  it("rejects duplicate agent snapshots and items owned by unknown agents", () => {
    const runtime = state([item("apple", "carried", 1)]);
    expect(() =>
      assertItemAppearanceInvariants({ ...runtime, agents: [runtime.agents[0]!, runtime.agents[0]!] }, 9),
    ).toThrow(/Duplicate agent/);
    const stranger = item("stranger", "carried", 1);
    expect(() =>
      assertItemAppearanceInvariants(
        {
          ...runtime,
          items: [
            ...runtime.items,
            { ...stranger, ownership: { kind: "carried", agentId: AgentIdSchema.parse("bob") } },
          ],
        },
        9,
      ),
    ).toThrow(/unknown agent/);
  });

  it("projects only the externally visible appearance to observers", () => {
    const projection = toPublicAppearanceProjection(state([], []), alice);
    expect(projection).toEqual({
      externallyVisible: { head: "short hair", upperBody: "jacket", lowerBody: "jeans" },
    });
    expect(JSON.stringify(projection)).not.toContain("undershirt");
  });

  it("round-trips only the W2-IF item/appearance fragment", () => {
    const runtime = state([item("apple", "carried", 2), item("shirt", "worn", 1)], ["shirt"]);
    const port = createItemAppearanceSerializationPort();
    const fields = port.serializeItemAppearance(runtime);
    expect(Object.keys(fields).sort()).toEqual(["agents", "items"]);
    const blank = state([], [], runtime.capacityUnitsByDefinition);
    expect(port.deserializeItemAppearance(fields, blank)).toEqual(runtime);
    expect(() =>
      port.deserializeItemAppearance({ ...fields, extra: true } as never, blank),
    ).toThrow();
  });
});
