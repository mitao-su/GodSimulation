import { compareStableIds, type AgentId } from "@god-sim/protocol";
import { describe, expect, it } from "vitest";

import { simulationTestWorld } from "../testing/simulation-test-fixtures";
import { SerializedWorldStateSchema } from "./snapshot-state-codec";
import { projectWorldSnapshot } from "./snapshot-projector";

describe("snapshot projection stable order", () => {
  it("serializes agent IDs in code-unit order regardless of ICU collation", () => {
    const world = simulationTestWorld();
    const [alice, bob] = [...world.agents.values()];
    if (!alice || !bob) throw new Error("Fixture must provide two agents");
    const ids = ["alice", "Alice", "a.b", "a_b"] as const;
    const agents = new Map(
      ids.map((id, index) => [
        id as AgentId,
        { ...(index % 2 === 0 ? alice : bob), id: id as AgentId },
      ]),
    );

    const state = SerializedWorldStateSchema.parse(
      projectWorldSnapshot({ ...world, agents }).state,
    );

    expect(state.agents.map((agent) => agent.id)).toEqual(
      [...ids].sort(compareStableIds),
    );
    expect([...ids].sort(compareStableIds)).not.toEqual(
      [...ids].sort((left, right) => left.localeCompare(right)),
    );
  });
});
