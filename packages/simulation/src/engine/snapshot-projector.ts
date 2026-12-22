import {
  compareStableIds,
  JsonValueSchema,
  WorldSnapshotCurrentSchema,
  type EventId,
  type JsonValue,
  type WorldSnapshotCurrent,
} from "@god-sim/protocol";

import type { WorldState } from "../world/world-state";
import {
  assertSnapshotCausality,
  eventSequenceInWorld,
} from "./snapshot-causality";

function serializeWorldState(world: WorldState): JsonValue {
  const pendingOperationTerminations = [...(world.pendingOperationTerminations?.entries() ?? [])]
    .sort(([left], [right]) => compareStableIds(left, right))
    .map(([callId, pending]) => ({
      ...pending,
      callId,
      operation: pending.operation,
      ...(pending.kind === "transaction_ready"
        ? { transaction: pending.transaction }
        : pending.preTerminationProposal === undefined
          ? {}
          : { preTerminationProposal: pending.preTerminationProposal }),
    }));
  return JsonValueSchema.parse({
    stateSchemaVersion: 4,
    name: world.name,
    mode: world.mode,
    suspendedMode: world.suspendedMode,
    reviewRequired: world.reviewRequired,
    randomState: world.randomState,
    map: world.map,
    agents: [...world.agents.values()]
      .sort((left, right) => compareStableIds(left.id, right.id))
      .map((agent) => ({
        ...agent,
        activeOperations: [...agent.activeOperations.values()]
          .sort((left, right) => compareStableIds(left.callId, right.callId))
          .map((operation) => operation),
        knowledge: {
          zoneId: agent.knowledge.zoneId,
          objects: [...agent.knowledge.objects.values()].sort((left, right) =>
            compareStableIds(left.entityId, right.entityId),
          ),
          agents: [...agent.knowledge.agents.values()].sort((left, right) =>
            compareStableIds(left.agentId, right.agentId),
          ),
          visibleEntityIds: [...agent.knowledge.visibleEntityIds].sort((left, right) =>
            compareStableIds(left, right),
          ),
          knownTraversalBlockers: [...agent.knowledge.knownTraversalBlockers.values()].sort(
            (left, right) => compareStableIds(left.entityId, right.entityId),
          ),
        },
      })),
    objects: [...world.objects.values()].sort((left, right) =>
      compareStableIds(left.id, right.id),
    ),
    decisionCycle:
      world.decisionCycle === null
        ? null
        : {
            id: world.decisionCycle.id,
            baseWorldVersion: world.decisionCycle.baseWorldVersion,
            requestedAgentIds: world.decisionCycle.requestedAgentIds,
            requests: [...world.decisionCycle.requests.entries()]
              .sort(([left], [right]) => compareStableIds(left, right))
              .map(([agentId, request]) => ({ agentId, ...request })),
          },
    technicalFailure: world.technicalFailure,
    pendingOperationTerminations,
    terminalOperationCallIds: [...(world.terminalOperationCallIds ?? [])].sort((left, right) =>
      compareStableIds(left, right),
    ),
  });
}

function collectCausalEventIds(world: WorldState): readonly EventId[] {
  const sourceIds = new Set<EventId>();
  for (const agent of world.agents.values()) {
    for (const value of agent.knowledge.objects.values()) {
      sourceIds.add(value.sourceEventId);
    }
    for (const value of agent.knowledge.agents.values()) {
      sourceIds.add(value.sourceEventId);
    }
    for (const value of agent.knowledge.knownTraversalBlockers.values()) {
      sourceIds.add(value.sourceEventId);
    }
    for (const memory of agent.memories) {
      sourceIds.add(memory.sourceEventId);
    }
  }

  return [...sourceIds]
    .filter((eventId) => {
      if (world.history.mode === "strict") return true;
      const sequence = eventSequenceInWorld(world.id, eventId);
      return sequence !== null && sequence >= world.history.causalFromSequence;
    })
    .sort((left, right) => {
      const leftSequence = eventSequenceInWorld(world.id, left);
      const rightSequence = eventSequenceInWorld(world.id, right);
      if (leftSequence === null || rightSequence === null) {
        return compareStableIds(left, right);
      }
      return leftSequence - rightSequence || compareStableIds(left, right);
    });
}

export function projectWorldSnapshot(world: WorldState): WorldSnapshotCurrent {
  const snapshot = WorldSnapshotCurrentSchema.parse({
    schemaVersion: 3,
    worldId: world.id,
    worldVersion: world.version,
    worldTick: world.tick,
    lastEventSequence: world.lastEventSequence,
    pluginLockHash: world.pluginLockHash,
    simulationRulesLock: world.simulationRulesLock,
    history: world.history,
    causalEventIds: collectCausalEventIds(world),
    state: serializeWorldState(world),
  });
  assertSnapshotCausality(snapshot);
  return snapshot;
}
