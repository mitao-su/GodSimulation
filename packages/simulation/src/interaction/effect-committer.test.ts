import { describe, expect, it } from "vitest";

import type { EffectProposal } from "@god-sim/plugin-sdk";

import { commitProposal } from "./effect-committer";
import { simulationTestWorld, testPluginRegistry } from "../testing/simulation-test-fixtures";

const metadata = {
  causationId: "interaction-use-fridge" as const,
  correlationId: "goal-use-fridge" as const,
};

describe("commitProposal", () => {
  it("rejects every effect when one effect is invalid", () => {
    const before = simulationTestWorld();
    const proposal: EffectProposal = {
      effects: [
        { type: "set_agent_need", agentId: "alice" as never, need: "bladder", value: 5 },
        {
          type: "reserve_occupancy",
          entityId: "missing-object" as never,
          agentId: "alice" as never,
          expectedObjectVersion: 0,
        },
      ],
    };

    const result = commitProposal(before, testPluginRegistry, proposal, metadata);

    expect(result).toMatchObject({ accepted: false, world: before });
    expect(result.world).toBe(before);
    expect(before.agents.get("alice" as never)?.bladder).toBe(30);
  });

  it("commits validated effects and semantic events atomically", () => {
    const before = simulationTestWorld();
    const proposal: EffectProposal = {
      effects: [
        { type: "set_agent_need", agentId: "alice" as never, need: "bladder", value: 5 },
        {
          type: "reserve_occupancy",
          entityId: "fridge-1" as never,
          agentId: "alice" as never,
          expectedObjectVersion: 0,
        },
      ],
    };

    const result = commitProposal(before, testPluginRegistry, proposal, metadata);

    expect(result.accepted).toBe(true);
    if (!result.accepted) return;
    expect(result.world.version).toBe(1);
    expect(result.world.agents.get("alice" as never)?.bladder).toBe(5);
    expect(result.world.objects.get("fridge-1" as never)).toMatchObject({
      version: 1,
      state: { holder: "alice" },
    });
    expect(result.events.map((event) => event.type)).toEqual([
      "agent_need_changed",
      "object_state_changed",
    ]);
    expect(before.version).toBe(0);
  });

  it("rejects occupancy for an agent that is not in the world", () => {
    const before = simulationTestWorld();
    const result = commitProposal(
      before,
      testPluginRegistry,
      {
        effects: [
          {
            type: "reserve_occupancy",
            entityId: "fridge-1" as never,
            agentId: "missing-agent" as never,
            expectedObjectVersion: 0,
          },
        ],
      },
      metadata,
    );

    expect(result).toMatchObject({
      accepted: false,
      reason: { code: "unknown_agent" },
      world: before,
    });
  });

  it("rejects a bodyFacts effect without an authoritative permission declaration", () => {
    const before = withOwningOperation(simulationTestWorld(), "core.move");
    const result = commitProposal(before, testPluginRegistry, bodyFactsProposal(), metadata);
    expect(result).toMatchObject({
      accepted: false,
      reason: { code: "permission_denied" },
      world: before,
    });
    if (result.accepted) return;
    expect(result.reason.message).toContain("body_facts_write");
  });

  it("rejects a bodyFacts effect whose correlation id is not an operation call id", () => {
    const before = withOwningOperation(simulationTestWorld(), "core.move");
    const result = commitProposal(before, testPluginRegistry, bodyFactsProposal(), {
      ...metadata,
      correlationId: "not a call id!",
    });
    expect(result).toMatchObject({
      accepted: false,
      reason: { code: "permission_denied" },
      world: before,
    });
    if (result.accepted) return;
    expect(result.reason.message).toContain("Invalid operation call id");
  });

  it("scopes permissions to the owning operation, not the whole agent definition", () => {
    const registry = {
      getAgent: () => ({
        definition: {
          operations: [
            { operationId: "core.wait", permissions: ["body_facts_write"] },
            { operationId: "core.think" },
          ],
        },
      }),
    } as unknown as Parameters<typeof commitProposal>[1];
    const unpermitted = withOwningOperation(simulationTestWorld(), "core.think");
    const denied = commitProposal(unpermitted, registry, bodyFactsProposal(), metadata);
    expect(denied).toMatchObject({ accepted: false, reason: { code: "permission_denied" } });

    const permitted = withOwningOperation(simulationTestWorld(), "core.wait");
    const rejectedForRuntime = commitProposal(permitted, registry, bodyFactsProposal(), metadata);
    expect(rejectedForRuntime).toMatchObject({
      accepted: false,
      reason: { code: "unsupported_effect" },
    });
  });
});

function bodyFactsProposal(): EffectProposal {
  return {
    effects: [
      {
        type: "set_body_facts",
        agentId: "alice" as never,
        permission: "body_facts_write",
        bodyFacts: { schemaVersion: 1 },
      },
    ],
  };
}

function withOwningOperation<T extends ReturnType<typeof simulationTestWorld>>(
  world: T,
  operationId: string,
): T {
  const agent = world.agents.get("alice" as never)!;
  return {
    ...world,
    agents: new Map(world.agents).set(agent.id, {
      ...agent,
      activeOperations: new Map(agent.activeOperations).set(metadata.correlationId as never, {
        operationId,
      } as never),
    }),
  } as T;
}
