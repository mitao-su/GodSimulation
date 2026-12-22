import {
  compareStableIds,
  verifySimulationRulesLock,
  type AgentId,
  type SimulationRulesLock,
  type WorldSnapshot,
} from "@god-sim/protocol";

import type { MapDefinition } from "../map/map-definition";
import {
  createOperationRuntimeContext,
  isOperationRuntimeCall,
  type OperationRuntimeCall,
} from "../execution/operation-runtime";
import type { SimulationRegistry } from "./simulation-registry";
import type { DecisionCycleState, WorldState } from "../world/world-state";
import type { SerializedWorldState } from "./snapshot-state-codec";

export function validateSnapshotRulesLock(
  snapshot: WorldSnapshot,
  configuredValue: SimulationRulesLock,
): SimulationRulesLock {
  const configured = verifySimulationRulesLock(configuredValue);
  if (snapshot.schemaVersion !== 3) return configured;

  let snapshotLock: SimulationRulesLock;
  try {
    snapshotLock = verifySimulationRulesLock(snapshot.simulationRulesLock);
  } catch (error) {
    throw new Error(
      "Snapshot simulation rules do not match the configured rule lock",
      { cause: error },
    );
  }
  if (
    snapshotLock.hash !== configured.hash ||
    JSON.stringify(snapshotLock.rules) !== JSON.stringify(configured.rules)
  ) {
    throw new Error(
      "Snapshot simulation rules do not match the configured rule lock",
    );
  }
  return configured;
}

export function validateSnapshotWorldIdentity(
  snapshot: WorldSnapshot,
  state: SerializedWorldState,
  expectedMap: MapDefinition,
): void {
  if (state.map.id !== snapshot.worldId || expectedMap.id !== snapshot.worldId) {
    throw new Error("Snapshot world ID does not match its map");
  }
  if (JSON.stringify(state.map) !== JSON.stringify(expectedMap)) {
    throw new Error("Snapshot map does not match the configured world definition");
  }
  if (state.name !== state.map.name) {
    throw new Error("Snapshot world name does not match its map");
  }
}

export function validateAndResolveSnapshotMode(
  state: SerializedWorldState,
  decisionCycle: DecisionCycleState | null,
): WorldState["suspendedMode"] {
  const hasPendingDecision = decisionCycle
    ? [...decisionCycle.requests.values()].some(
        (request) => request.acceptedProposal === null,
      )
    : false;
  const suspendedMode =
    state.suspendedMode === undefined
      ? state.mode === "TECHNICALLY_BLOCKED"
        ? decisionCycle === null
          ? "RUNNING"
          : hasPendingDecision
            ? "THINKING"
            : "READY_FOR_RELEASE"
        : null
      : state.suspendedMode;
  if (
    (state.mode === "TECHNICALLY_BLOCKED") !==
    (state.technicalFailure !== null)
  ) {
    throw new Error("Snapshot technical failure does not match its world mode");
  }
  if (
    (state.mode === "TECHNICALLY_BLOCKED") !== (suspendedMode !== null)
  ) {
    throw new Error("Snapshot suspended mode does not match its world mode");
  }
  const resumableMode =
    state.mode === "TECHNICALLY_BLOCKED" ? suspendedMode : state.mode;
  if (!resumableMode) throw new Error("Snapshot has no resumable world mode");
  if (resumableMode === "RUNNING" && decisionCycle !== null) {
    throw new Error("Running snapshot cannot retain a decision cycle");
  }
  if (resumableMode !== "RUNNING" && decisionCycle === null) {
    throw new Error("Frozen snapshot requires a decision cycle");
  }
  if (resumableMode === "READY_FOR_RELEASE" && hasPendingDecision) {
    throw new Error("Ready snapshot still has pending decisions");
  }
  if (resumableMode === "THINKING" && !hasPendingDecision) {
    throw new Error("Thinking snapshot has no pending decision");
  }
  return suspendedMode;
}

export function validateRestoredOperations(
  world: WorldState,
  registry: SimulationRegistry,
): void {
  for (const [agentId, agent] of [...world.agents].sort(([left], [right]) =>
    compareStableIds(left, right),
  )) {
    for (const operation of [...agent.activeOperations.values()].sort(
      (left, right) => compareStableIds(left.callId, right.callId),
    )) {
      if (isOperationRuntimeCall(operation)) {
        validateRestoredHostedOperation(world, registry, agentId, operation);
        continue;
      }
      const runtime = registry.getOperation(operation.operationId);
      if (!runtime) {
        throw new Error(
          `Snapshot operation ${operation.callId} uses unregistered operation ${operation.operationId}`,
        );
      }
      if (
        operation.taskSlots.length !== runtime.taskSlots.length ||
        operation.taskSlots.some(
          (track, index) => track !== runtime.taskSlots[index],
        )
      ) {
        throw new Error(
          `Snapshot operation ${operation.callId} task slots do not match ${operation.operationId}`,
        );
      }
      const context = createOperationRuntimeContext(world, registry, agentId);
      const parsedArguments = runtime
        .argumentsSchema(context)
        .safeParse(operation.arguments);
      if (!parsedArguments.success) {
        throw new Error(
          `Snapshot operation ${operation.callId} has incompatible arguments`,
          { cause: parsedArguments.error },
        );
      }
      const parsedState = runtime.stateSchema.safeParse(operation.state);
      if (!parsedState.success) {
        throw new Error(
          `Snapshot operation ${operation.callId} has an incompatible state`,
          { cause: parsedState.error },
        );
      }
      // Generic progress and duration invariants. They hold for every
      // operation regardless of runtime: individual actions never exceed
      // their own duration, the call-level cumulative progress never
      // trails the current action, and fixed-duration calls never exceed
      // the total locked at creation time. Runtime-specific structure
      // (including stricter per-runtime progress relations) is validated
      // by `validateRestored` below.
      for (const action of operation.plan.actions) {
        if (action.progressTicks > action.durationTicks) {
          throw new Error(
            `Snapshot operation ${operation.callId} has invalid action progress`,
          );
        }
      }
      const currentAction = operation.plan.actions[operation.plan.currentActionIndex];
      // The call-level cumulative progress must cover every completed
      // prefix action in full plus the current action's own progress.
      // Replanned operations (for example a rerouted move) legitimately
      // exceed this floor because their cumulative progress retains ticks
      // spent on the replaced plan, hence `>=` rather than equality. The
      // sum saturates so a pathological MAX_SAFE_INTEGER duration cannot
      // overflow into an acceptance.
      let completedPrefixTicks = 0;
      for (const action of operation.plan.actions.slice(
        0,
        operation.plan.currentActionIndex,
      )) {
        if (action.progressTicks === action.durationTicks) {
          // Finished normally: contributes its full duration to the floor.
          completedPrefixTicks = Math.min(
            completedPrefixTicks + action.durationTicks,
            Number.MAX_SAFE_INTEGER,
          );
          continue;
        }
        // The runner advances `currentActionIndex` only after an action
        // completes, with one exception: a traversal action that was
        // never started is skipped when its object no longer blocks
        // movement (a stale traversal). Such an action spent no ticks
        // and contributes nothing to the floor. Anything else before
        // the cursor is work the snapshot claims was done but wasn't.
        const skippedStaleTraversal =
          action.kind === "interact_object" &&
          action.purpose === "automatic_traversal" &&
          action.progressTicks === 0 &&
          action.started !== true;
        if (!skippedStaleTraversal) {
          throw new Error(
            `Snapshot operation ${operation.callId} has an unfinished prefix action`,
          );
        }
      }
      const progressFloor = Math.min(
        completedPrefixTicks + (currentAction?.progressTicks ?? 0),
        Number.MAX_SAFE_INTEGER,
      );
      if (operation.progressTicks < progressFloor) {
        throw new Error(
          `Snapshot operation ${operation.callId} has invalid action progress`,
        );
      }
      if (
        operation.duration.kind === "fixed" &&
        operation.progressTicks > operation.duration.totalTicks
      ) {
        throw new Error(
          `Snapshot operation ${operation.callId} exceeds its fixed duration`,
        );
      }
      try {
        runtime.validateRestored(context, operation);
      } catch (error) {
        throw new Error(
          `Snapshot operation ${operation.callId} has an incompatible plan`,
          { cause: error },
        );
      }
    }
  }
}

function validateRestoredHostedOperation(
  world: WorldState,
  registry: SimulationRegistry,
  agentId: AgentId,
  operation: OperationRuntimeCall,
): void {
  const runtime = registry.getHostedOperation(
    operation.operationId,
    operation.hostDefinition,
  );
  if (!runtime) {
    throw new Error(
      `Snapshot hosted operation ${operation.callId} uses an unregistered operation ${operation.operationId} on ${operation.hostDefinition.hostDefinitionId}`,
    );
  }
  if (
    runtime.id !== operation.operationId ||
    runtime.host.kind !== operation.hostDefinition.kind ||
    runtime.host.hostDefinitionId !== operation.hostDefinition.hostDefinitionId ||
    operation.host.kind !== operation.hostDefinition.kind ||
    !sameTaskSlots(operation.taskSlots, runtime.taskSlots) ||
    runtime.duration.kind !== operation.duration.kind ||
    runtime.target.kind !== operation.target.kind
  ) {
    throw new Error(
      `Snapshot hosted operation ${operation.callId} has an inconsistent host binding`,
    );
  }
  if (operation.host.kind === "agent") {
    const host = world.agents.get(operation.host.hostEntityId);
    if (!host || operation.host.hostEntityId !== agentId || host.definitionId !== operation.hostDefinition.hostDefinitionId) {
      throw new Error(
        `Snapshot hosted operation ${operation.callId} has an invalid agent host`,
      );
    }
  } else {
    const host = world.objects.get(operation.host.hostEntityId);
    if (!host || host.definitionId !== operation.hostDefinition.hostDefinitionId) {
      throw new Error(
        `Snapshot hosted operation ${operation.callId} has an invalid object host`,
      );
    }
  }
  if (operation.target.kind === "character" && !world.agents.has(operation.target.targetCharacterId)) {
    throw new Error(
      `Snapshot hosted operation ${operation.callId} targets an unknown character`,
    );
  }
  if (operation.target.kind === "object" && !world.objects.has(operation.target.targetEntityId)) {
    throw new Error(
      `Snapshot hosted operation ${operation.callId} targets an unknown object`,
    );
  }
  const parsedArguments = runtime.parametersSchema.safeParse(operation.arguments);
  if (!parsedArguments.success) {
    throw new Error(
      `Snapshot hosted operation ${operation.callId} has incompatible arguments`,
      { cause: parsedArguments.error },
    );
  }
  const parsedState = runtime.stateSchema.safeParse(operation.state);
  if (!parsedState.success) {
    throw new Error(
      `Snapshot hosted operation ${operation.callId} has an incompatible state`,
      { cause: parsedState.error },
    );
  }
  if (
    operation.firstStepState === "pending" &&
    operation.progressTicks !== 0
  ) {
    throw new Error(
      `Snapshot hosted operation ${operation.callId} is pending but has progressed`,
    );
  }
  if (
    operation.duration.kind === "fixed" &&
    operation.progressTicks > operation.duration.totalTicks
  ) {
    throw new Error(
      `Snapshot hosted operation ${operation.callId} exceeds its fixed duration`,
    );
  }
}

function sameTaskSlots(
  left: readonly string[],
  right: readonly string[],
): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}
