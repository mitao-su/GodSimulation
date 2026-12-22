import { compareStableIds, type AgentId } from "@god-sim/protocol";
import { describe, expect, it } from "vitest";

import { simulationTestWorld } from "../testing/simulation-test-fixtures";
import { requestDecisions } from "./decision-gate";

describe("decision request stable order", () => {
  it("orders requests and prompt inputs by code-unit order, not ICU collation", () => {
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
    const specs = ids.map((id) => ({
      agentId: id as AgentId,
      reason: { code: "initial_goal" as const, summary: "Choose" },
    }));

    const transition = requestDecisions({ ...world, agents }, specs);

    expect(transition.world.decisionCycle?.requestedAgentIds).toEqual(
      [...ids].sort(compareStableIds),
    );
    expect(transition.promptInputs.map((input) => input.agentId)).toEqual(
      [...ids].sort(compareStableIds),
    );
    expect([...ids].sort(compareStableIds)).not.toEqual(
      [...ids].sort((left, right) => left.localeCompare(right)),
    );
  });
});
