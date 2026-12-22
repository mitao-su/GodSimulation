import { describe, expect, it } from "vitest";

import { arbitrateInteractionBatch } from "./effect-arbiter";
import { simulationTestWorld } from "../testing/simulation-test-fixtures";

const alice = {
  intentId: "intent-alice",
  agentId: "alice" as never,
  entityId: "fridge-1" as never,
  interactionId: "use",
  arrivalTick: 8,
};

const bob = {
  intentId: "intent-bob",
  agentId: "bob" as never,
  entityId: "fridge-1" as never,
  interactionId: "use",
  arrivalTick: 8,
};

describe("arbitrateInteractionBatch", () => {
  it("does not let input iteration order choose a same-tick winner", () => {
    const world = simulationTestWorld();
    const forward = arbitrateInteractionBatch(world, [alice, bob]);
    const reverse = arbitrateInteractionBatch(world, [bob, alice]);

    expect(forward.decisions).toEqual(reverse.decisions);
    expect(forward.randomState).toBe(reverse.randomState);
    expect(forward.decisions.filter((decision) => decision.accepted)).toHaveLength(1);
  });

  it("orders same-tick contenders by code-unit ID order regardless of ICU collation", () => {
    const world = simulationTestWorld();
    const contenders = ["a.b", "Alice"].map((agentId) => ({
      intentId: `intent-${agentId}`,
      agentId: agentId as never,
      entityId: "fridge-1" as never,
      interactionId: "use",
      arrivalTick: 8,
    }));

    const result = arbitrateInteractionBatch(world, contenders);
    expect(result.records[0]?.contenderAgentIds).toEqual(["Alice", "a.b"]);
    expect(["Alice", "a.b"].sort((left, right) => left.localeCompare(right))).toEqual([
      "a.b",
      "Alice",
    ]);
  });

  it("always accepts the earlier arrival without consuming randomness", () => {
    const world = simulationTestWorld();
    const result = arbitrateInteractionBatch(world, [alice, { ...bob, arrivalTick: 7 }]);

    expect(result.decisions.find((decision) => decision.accepted)?.agentId).toBe("bob");
    expect(result.randomState).toBe(world.randomState);
  });
});
