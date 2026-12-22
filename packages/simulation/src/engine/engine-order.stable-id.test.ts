import { compareStableIds, type AgentId } from "@god-sim/protocol";
import { describe, expect, it } from "vitest";

import {
  simulationTestWorld,
  testPluginRegistry,
} from "../testing/simulation-test-fixtures";
import { projectWorldView } from "./view-projector";

describe("world view stable order", () => {
  it("projects agent summaries and render entities by code-unit order, not ICU collation", () => {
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

    const view = projectWorldView(
      { ...world, agents },
      testPluginRegistry,
      0,
      [],
    );

    expect(view.agents.map((agent) => agent.agentId)).toEqual(
      [...ids].sort(compareStableIds),
    );
    expect(
      view.entities
        .filter((entity) => entity.kind === "agent")
        .map((entity) => entity.entityId),
    ).toEqual([...ids].sort(compareStableIds));
    expect([...ids].sort(compareStableIds)).not.toEqual(
      [...ids].sort((left, right) => left.localeCompare(right)),
    );
  });
});
