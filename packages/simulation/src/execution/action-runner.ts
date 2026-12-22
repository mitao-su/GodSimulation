import { compareStableIds } from "@god-sim/protocol";
import type {
  AgentId,
  DomainEvent,
  EntityId,
  JsonObject,
  OperationCallId,
  OperationTechnicalFailure,
} from "@god-sim/protocol";

import type {
  ActiveOperation,
  OperationAction,
  OperationInteractionPurpose,
  OperationObjectInteractionAction,
} from "./operation";
import { operationTechnicalFailure } from "./operation-failure-classifier";
import {
  completeOperationLifecycle,
  failOperationLifecycle,
  mapOperationArbitrationFailure,
  startOperationLifecycle,
  tickOperationLifecycle,
  type OperationLifecycleTransitionResult,
} from "./operation-lifecycle-runner";
import type {
  HostedOperationRuntimeRegistry,
  OperationRuntimeCall,
  OperationTerminationTransaction,
} from "./operation-runtime";
import { isOperationRuntimeCall } from "./operation-runtime";
import {
  commitHostedOperationTerminations,
} from "./operation-termination";
import { operationCallIdsInTrackOrder } from "./task-tracks";
import {
  arbitrateInteractionBatch,
  type InteractionIntent,
} from "../interaction/effect-arbiter";
import { commitProposal } from "../interaction/effect-committer";
import {
  clearActiveOperation,
  type ActiveOperationCleanupResult,
} from "./operation-state";
import { appendDomainEvent } from "../engine/event-writer";
import type { PluginRegistry } from "../world/plugin-registry";
import { SpatialIndex } from "../world/spatial-index";
import type {
  AgentState,
  WorldState,
} from "../world/world-state";

const ZERO_TICKS = 0;

export interface ActionInteractionIntent extends InteractionIntent {
  readonly callId: OperationCallId;
  readonly actionId: string;
  readonly purpose: OperationInteractionPurpose;
}

export interface InteractionCompletionRequest {
  readonly callId: OperationCallId;
  readonly actionId: string;
  readonly agentId: AgentId;
  readonly entityId: EntityId;
  readonly interactionId: string;
  readonly purpose: OperationInteractionPurpose;
}

export interface OperationFailure {
  readonly code: string;
  readonly callId: OperationCallId;
  readonly actionId: string;
  readonly entityId?: EntityId;
  readonly purpose?: OperationInteractionPurpose;
  readonly summary: string;
  readonly details?: JsonObject;
}

export interface AgentOperationFailure {
  readonly agentId: AgentId;
  readonly failure: OperationFailure;
}

export interface CompletedOperation {
  readonly agentId: AgentId;
  readonly callId: OperationCallId;
  readonly label: string;
  readonly result?: JsonObject;
}

export interface OperationAdvanceResult {
  readonly world: WorldState;
  readonly interactionIntents: readonly ActionInteractionIntent[];
  readonly completionRequests: readonly InteractionCompletionRequest[];
  readonly failures: readonly AgentOperationFailure[];
  readonly completedOperations: readonly CompletedOperation[];
}

function replaceCurrentAction(
  operation: ActiveOperation,
  action: OperationAction,
): ActiveOperation {
  const actions = [...operation.plan.actions];
  actions[operation.plan.currentActionIndex] = action;
  return {
    ...operation,
    plan: { ...operation.plan, actions },
  };
}

function replaceOperation(
  agent: AgentState,
  operation: ActiveOperation,
): AgentState {
  return {
    ...agent,
    activeOperations: new Map(agent.activeOperations).set(
      operation.callId,
      operation,
    ),
  };
}

function clearOperation(
  agent: AgentState,
  callId: OperationCallId,
): AgentState {
  const activeOperations = new Map(agent.activeOperations);
  activeOperations.delete(callId);
  return {
    ...agent,
    taskTracks: {
      HEAD:
        agent.taskTracks.HEAD.kind === "operation" &&
        agent.taskTracks.HEAD.callId === callId
          ? { kind: "empty" }
          : agent.taskTracks.HEAD,
      BODY:
        agent.taskTracks.BODY.kind === "operation" &&
        agent.taskTracks.BODY.callId === callId
          ? { kind: "empty" }
          : agent.taskTracks.BODY,
    },
    activeOperations,
  };
}

function finishCurrentAction(
  agent: AgentState,
  operation: ActiveOperation,
): { readonly agent: AgentState; readonly operationCompleted: boolean } {
  const nextIndex = operation.plan.currentActionIndex + 1;
  if (nextIndex >= operation.plan.actions.length) {
    return {
      agent: clearOperation(agent, operation.callId),
      operationCompleted: true,
    };
  }
  return {
    agent: replaceOperation(agent, {
      ...operation,
      plan: { ...operation.plan, currentActionIndex: nextIndex },
    }),
    operationCompleted: false,
  };
}

function movementFailure(
  operation: ActiveOperation,
  actionId: string,
  blockerId: EntityId,
): OperationFailure {
  return {
    code: "movement_blocked",
    callId: operation.callId,
    actionId,
    entityId: blockerId,
    summary: `Movement blocked by ${blockerId}`,
  };
}

function emptyResult(world: WorldState): OperationAdvanceResult {
  return {
    world,
    interactionIntents: [],
    completionRequests: [],
    failures: [],
    completedOperations: [],
  };
}

export function advanceOperations(
  world: WorldState,
  registry: PluginRegistry,
): OperationAdvanceResult {
  if (world.mode !== "RUNNING") return emptyResult(world);

  const agents = new Map(world.agents);
  const interactionIntents: ActionInteractionIntent[] = [];
  const completionRequests: InteractionCompletionRequest[] = [];
  const failures: AgentOperationFailure[] = [];
  const completedOperations: CompletedOperation[] = [];
  const ticksPerCell =
    world.simulationRulesLock.rules.operations.move.ticksPerCell;

  for (const agentId of [...agents.keys()].sort((left, right) =>
    compareStableIds(left, right),
  )) {
    let agent = agents.get(agentId)!;
    const callIds = operationCallIdsInTrackOrder(agent.taskTracks);
    for (const callId of callIds) {
      const operation = agent.activeOperations.get(callId);
      if (!operation) {
        throw new Error(`Task track references missing operation ${callId}`);
      }
      // W1-IF hosted calls are advanced by the hosted batch below the
      // legacy action runner. They share the active-call table but do not
      // have a legacy action plan to interpret here.
      if (isOperationRuntimeCall(operation)) continue;
      const action = operation.plan.actions[operation.plan.currentActionIndex];
      if (!action) {
        agent = clearOperation(agent, callId);
        completedOperations.push({ agentId, callId, label: operation.label });
        continue;
      }

      // 旧 ActiveOperation 快照仍可能经过 legacy runner。观察/等待的
      // 零时长动作不应伪造一个 Tick 的进度，否则会违反 progress <= duration。
      if (
        action.durationTicks === ZERO_TICKS &&
        (action.kind === "observe" || action.kind === "wait")
      ) {
        const finished = finishCurrentAction(agent, operation);
        agent = finished.agent;
        if (finished.operationCompleted) {
          completedOperations.push({ agentId, callId, label: operation.label });
        }
        continue;
      }

      const progressedOperation = {
        ...operation,
        progressTicks: operation.progressTicks + 1,
      };

      if (action.kind === "interact_object") {
        const progressedAction = {
          ...action,
          progressTicks: action.progressTicks + 1,
        };
        const progressed = replaceCurrentAction(
          progressedOperation,
          progressedAction,
        );
        agent = replaceOperation(agent, progressed);
        if (!action.started) {
          interactionIntents.push({
            intentId: `${action.id}:start`,
            callId,
            actionId: action.id,
            agentId,
            entityId: action.targetEntityId,
            interactionId: action.interactionId,
            arrivalTick: world.tick,
            purpose: action.purpose,
          });
        } else if (progressedAction.progressTicks >= progressedAction.durationTicks) {
          completionRequests.push({
            callId,
            actionId: action.id,
            agentId,
            entityId: action.targetEntityId,
            interactionId: action.interactionId,
            purpose: action.purpose,
          });
        }
        continue;
      }

      if (action.kind === "move") {
        const nextProgress = action.progressTicks + 1;
        let nextPosition = agent.position;
        if (nextProgress % ticksPerCell === 0) {
          const pathIndex = nextProgress / ticksPerCell;
          const candidate = action.path[pathIndex];
          if (!candidate) {
            throw new Error(`Move action ${action.id} has invalid path progress`);
          }
          const currentWorld = { ...world, agents };
          const blockers = new SpatialIndex(
            currentWorld,
            registry,
          ).blockingObjectsAt(candidate, agentId);
          if (blockers.length > 0) {
            agent = replaceOperation(agent, progressedOperation);
            failures.push({
              agentId,
              failure: movementFailure(operation, action.id, blockers[0]!.id),
            });
            continue;
          }
          nextPosition = candidate;
        }
        const progressedAction = { ...action, progressTicks: nextProgress };
        const progressed = replaceCurrentAction(
          progressedOperation,
          progressedAction,
        );
        agent = replaceOperation({ ...agent, position: nextPosition }, progressed);
        if (progressedAction.progressTicks >= progressedAction.durationTicks) {
          const finished = finishCurrentAction(agent, progressed);
          agent = finished.agent;
          if (finished.operationCompleted) {
            completedOperations.push({ agentId, callId, label: operation.label });
          }
        }
        continue;
      }

      const progressedAction = {
        ...action,
        progressTicks: action.progressTicks + 1,
      };
      const progressed = replaceCurrentAction(
        progressedOperation,
        progressedAction,
      );
      agent = replaceOperation(agent, progressed);
      if (progressedAction.progressTicks >= progressedAction.durationTicks) {
        const finished = finishCurrentAction(agent, progressed);
        agent = finished.agent;
        if (finished.operationCompleted) {
          completedOperations.push({ agentId, callId, label: operation.label });
        }
      }
    }
    agents.set(agentId, agent);
  }

  return {
    world: { ...world, agents },
    interactionIntents,
    completionRequests,
    failures,
    completedOperations,
  };
}

function updateObjectAction(
  world: WorldState,
  agentId: AgentId,
  callId: OperationCallId,
  actionId: string,
  update: (
    action: OperationObjectInteractionAction,
  ) => OperationObjectInteractionAction,
): WorldState {
  const agent = world.agents.get(agentId);
  const operation = agent?.activeOperations.get(callId);
  const action = operation?.plan.actions[operation.plan.currentActionIndex];
  if (
    !agent ||
    !operation ||
    !action ||
    action.id !== actionId ||
    action.kind !== "interact_object"
  ) {
    throw new Error(`Action ${actionId} is not current for ${agentId}:${callId}`);
  }
  const nextAgent = replaceOperation(
    agent,
    replaceCurrentAction(operation, update(action)),
  );
  return {
    ...world,
    agents: new Map(world.agents).set(agentId, nextAgent),
  };
}

export function markInteractionStarted(
  world: WorldState,
  agentId: AgentId,
  callId: OperationCallId,
  actionId: string,
): WorldState {
  return updateObjectAction(world, agentId, callId, actionId, (action) => ({
    ...action,
    started: true,
  }));
}

export function markInteractionCompleted(
  world: WorldState,
  agentId: AgentId,
  callId: OperationCallId,
  actionId: string,
): { readonly world: WorldState; readonly operationCompleted: boolean } {
  const unchanged = updateObjectAction(
    world,
    agentId,
    callId,
    actionId,
    (action) => action,
  );
  const agent = unchanged.agents.get(agentId)!;
  const operation = agent.activeOperations.get(callId)!;
  const finished = finishCurrentAction(agent, operation);
  return {
    world: {
      ...unchanged,
      agents: new Map(unchanged.agents).set(agentId, finished.agent),
    },
    operationCompleted: finished.operationCompleted,
  };
}

export function terminateOperation(
  world: WorldState,
  agentId: AgentId,
  callId: OperationCallId,
): WorldState {
  const result: ActiveOperationCleanupResult = clearActiveOperation(
    world,
    agentId,
    callId,
  );
  if (result.kind === "technical_failure") {
    throw new Error(result.failure.message);
  }
  return result.world;
}

export function replaceActiveOperation(
  world: WorldState,
  agentId: AgentId,
  operation: ActiveOperation,
): WorldState {
  const agent = world.agents.get(agentId);
  if (!agent?.activeOperations.has(operation.callId)) {
    throw new Error(`Operation ${operation.callId} is not active for ${agentId}`);
  }
  return {
    ...world,
    agents: new Map(world.agents).set(
      agentId,
      replaceOperation(agent, operation),
    ),
  };
}

interface HostedOperationAdvanceBase {
  readonly world: WorldState;
  readonly operation: OperationRuntimeCall;
  readonly events: readonly DomainEvent[];
}

type HostedOperationRunningResult = HostedOperationAdvanceBase & {
  readonly kind: "running";
  /** 生命周期提议等待批量仲裁/提交；单调用推进不会直接写世界。 */
  readonly proposal?: OperationLifecycleTransitionResult["proposal"];
  readonly phase?: "start" | "tick";
};

type HostedOperationTerminationReadyResult = HostedOperationAdvanceBase & {
  readonly kind: "termination_ready";
  readonly transaction: OperationTerminationTransaction;
  readonly preTerminationProposal?: {
    readonly proposal: OperationLifecycleTransitionResult["proposal"];
    readonly phase: "start" | "tick";
  };
};

export interface HostedOperationTerminationPendingResult
  extends HostedOperationAdvanceBase {
  readonly kind: "termination_pending";
  readonly pending: {
    readonly outcome: "completed";
    readonly source: "duration_elapsed" | "operation_signalled_completion";
    readonly operation: OperationRuntimeCall;
    readonly preTerminationProposal?: {
      readonly proposal: OperationLifecycleTransitionResult["proposal"];
      readonly phase: "start" | "tick";
    };
  };
  readonly failure: OperationTechnicalFailure;
}

type HostedOperationTechnicalFailureResult = HostedOperationAdvanceBase & {
  readonly kind: "technical_failure";
  readonly failure: OperationTechnicalFailure;
};

export type HostedOperationAdvanceResult =
  | (HostedOperationAdvanceBase & { readonly kind: "not_advanced" })
  | HostedOperationRunningResult
  | HostedOperationTerminationReadyResult
  | HostedOperationTerminationPendingResult
  | HostedOperationTechnicalFailureResult;

function hostedTechnicalFailure(
  world: WorldState,
  operation: OperationRuntimeCall,
  failure: OperationTechnicalFailure,
  events: readonly DomainEvent[] = [],
): HostedOperationTechnicalFailureResult {
  return { kind: "technical_failure", world, operation, events, failure };
}

function commitLifecycleTransition(
  world: WorldState,
  registry: HostedOperationRuntimeRegistry,
  previousOperation: OperationRuntimeCall,
  proposal: OperationLifecycleTransitionResult["proposal"],
  callId: OperationCallId,
  phase: "start" | "tick",
):
  | { readonly kind: "committed"; readonly world: WorldState; readonly events: readonly DomainEvent[] }
  | HostedOperationTechnicalFailureResult {
  let committed;
  try {
    committed = commitProposal(world, registry, proposal, {
      causationId: `${callId}:${phase}:${world.tick}`,
      correlationId: callId,
    });
  } catch (error) {
    const description = error instanceof Error ? error.message : String(error);
    return hostedTechnicalFailure(
      world,
      previousOperation,
      operationTechnicalFailure(
        "plugin",
        "operation_lifecycle_effect_exception",
        `Operation ${phase} effect commit threw: ${description}`,
        true,
      ),
    );
  }
  if (!committed.accepted) {
    return hostedTechnicalFailure(
      world,
      previousOperation,
      operationTechnicalFailure(
        "plugin",
        "operation_lifecycle_effect_rejected",
        `Operation ${phase} effect was rejected (${committed.reason.code}): ${committed.reason.message}`,
        true,
      ),
    );
  }
  return { kind: "committed", world: committed.world, events: committed.events };
}

function projectLifecycleProposal(
  world: WorldState,
  registry: HostedOperationRuntimeRegistry,
  operation: OperationRuntimeCall,
  proposal: OperationLifecycleTransitionResult["proposal"],
  phase: "start" | "tick",
):
  | {
      readonly kind: "projected";
      readonly world: WorldState;
      readonly events: readonly DomainEvent[];
    }
  | HostedOperationTechnicalFailureResult {
  try {
    const projected = commitProposal(world, registry, proposal, {
      causationId: `${operation.callId}:${phase}:${world.tick}`,
      correlationId: operation.callId,
    });
    if (!projected.accepted) {
      return hostedTechnicalFailure(
        world,
        operation,
        operationTechnicalFailure(
          "plugin",
          "operation_lifecycle_effect_rejected",
          `Operation ${phase} effect was rejected (${projected.reason.code}): ${projected.reason.message}`,
          true,
        ),
      );
    }
    return { kind: "projected", world: projected.world, events: projected.events };
  } catch (error) {
    const description = error instanceof Error ? error.message : String(error);
    return hostedTechnicalFailure(
      world,
      operation,
      operationTechnicalFailure(
        "plugin",
        "operation_lifecycle_effect_exception",
        `Operation ${phase} effect commit threw: ${description}`,
        true,
      ),
    );
  }
}

function completeHostedOperation(
  world: WorldState,
  registry: HostedOperationRuntimeRegistry,
  agentId: AgentId,
  operation: OperationRuntimeCall,
  events: readonly DomainEvent[],
  source: "duration_elapsed" | "operation_signalled_completion",
  preTerminationProposal?: HostedOperationTerminationReadyResult["preTerminationProposal"],
): HostedOperationAdvanceResult {
  const completed = completeOperationLifecycle(
    { world, registry, agentId, operation },
    source,
  );
  if (completed.kind === "technical_failure") {
    return {
      world,
      operation: completed.operation,
      events,
      kind: "termination_pending",
      pending: {
        outcome: "completed",
        source,
        operation: completed.operation,
        ...(preTerminationProposal === undefined ? {} : { preTerminationProposal }),
      },
      failure: completed.failure,
    };
  }
  return {
    kind: "termination_ready",
    world,
    operation: completed.operation,
    events,
    transaction: completed.transaction,
    ...(preTerminationProposal === undefined ? {} : { preTerminationProposal }),
  };
}

/**
 * 重试此前已经收到完成信号、但 complete 阶段技术失败的调用。
 * 该入口只重试 complete，不会再次消费 tick 的完成信号。
 */
export function resumeHostedOperationTermination(
  world: WorldState,
  registry: HostedOperationRuntimeRegistry,
  agentId: AgentId,
  pending: HostedOperationTerminationPendingResult["pending"],
): HostedOperationAdvanceResult {
  let completionWorld = world;
  let completionEvents: readonly DomainEvent[] = [];
  if (pending.preTerminationProposal) {
    const projected = projectLifecycleProposal(
      world,
      registry,
      pending.operation,
      pending.preTerminationProposal.proposal,
      pending.preTerminationProposal.phase,
    );
    if (projected.kind === "technical_failure") return projected;
    completionWorld = projected.world;
    completionEvents = projected.events;
  }
  const completed = completeOperationLifecycle(
    { world: completionWorld, registry, agentId, operation: pending.operation },
    pending.source,
  );
  if (completed.kind === "technical_failure") {
    return {
      kind: "termination_pending",
      world,
      operation: pending.operation,
      events: [],
      pending,
      failure: completed.failure,
    };
  }
  return {
    kind: "termination_ready",
    world: completionWorld,
    operation: completed.operation,
    events: completionEvents,
    transaction: completed.transaction,
  };
}

export interface HostedOperationBatchEntry {
  readonly agentId: AgentId;
  readonly operation: OperationRuntimeCall;
}

export interface HostedOperationBatchResult {
  readonly world: WorldState;
  readonly events: readonly DomainEvent[];
  readonly results: readonly {
    readonly agentId: AgentId;
    readonly callId: OperationCallId;
    readonly result: HostedOperationAdvanceResult;
  }[];
}

export type HostedTerminationRetryResult =
  | {
      readonly kind: "committed";
      readonly world: WorldState;
      readonly events: readonly DomainEvent[];
      readonly agentIds: readonly AgentId[];
    }
  | {
      readonly kind: "technical_failure";
      readonly failure: OperationTechnicalFailure;
    };

/** 在恢复命令处理阶段直接提交冻结终止事务，不推进模拟时钟。 */
export function retryPendingHostedOperationTerminations(
  world: WorldState,
  registry: HostedOperationRuntimeRegistry,
): HostedTerminationRetryResult {
  const pending = [...(world.pendingOperationTerminations?.entries() ?? [])].sort(
    ([left], [right]) =>
      compareStableIds(left, right),
  );
  if (pending.length === 0) {
    return { kind: "committed", world, events: [], agentIds: [] };
  }
  let retryWorld = world;
  const retryEvents: DomainEvent[] = [];
  const ready: Array<{ operation: OperationRuntimeCall; transaction: OperationTerminationTransaction }> = [];
  const readyAgents: AgentId[] = [];
  for (const [, value] of pending) {
    if (value.kind === "complete_pending") {
      const resumed = resumeHostedOperationTermination(
        retryWorld,
        registry,
        value.agentId,
        {
          outcome: "completed",
          source: value.source,
          operation: value.operation,
          ...(value.preTerminationProposal === undefined ? {} : { preTerminationProposal: value.preTerminationProposal }),
        },
      );
      if (resumed.kind === "termination_pending") {
        return { kind: "technical_failure", failure: resumed.failure };
      }
      if (resumed.kind !== "termination_ready") {
        return {
          kind: "technical_failure",
          failure: operationTechnicalFailure("protocol", "operation_termination_retry_incomplete", "Pending completion did not produce a termination transaction.", true),
        };
      }
      retryWorld = resumed.world;
      retryEvents.push(...resumed.events);
      ready.push({ operation: resumed.operation, transaction: resumed.transaction });
      readyAgents.push(value.agentId);
    } else {
      ready.push({ operation: value.operation, transaction: value.transaction });
      readyAgents.push(value.agentId);
    }
  }
  const committed = commitHostedOperationTerminations(retryWorld, registry, ready);
  if (committed.kind === "technical_failure") return committed;
  return {
    kind: "committed",
    world: {
      ...committed.world,
      pendingOperationTerminations: new Map(),
    },
    events: [...retryEvents, ...committed.events],
    agentIds: [...new Set(readyAgents)].sort((left, right) => compareStableIds(left, right)),
  };
}

/**
 * 将 hosted runner 的非终态调用状态写回唯一 active-call 表。
 * 终态调用已由批量终止事务清理；技术失败则保留当前调用，交由引擎
 * 抛出结构化失败并冻结世界。这里不创建第二个 hosted 状态容器。
 */
export function applyHostedOperationBatchResult(
  batch: HostedOperationBatchResult,
): WorldState {
  const agents = new Map(batch.world.agents);
  for (const entry of batch.results) {
    if (
      entry.result.kind !== "running" &&
      entry.result.kind !== "termination_pending" &&
      entry.result.kind !== "technical_failure"
    ) {
      continue;
    }
    const agent = agents.get(entry.agentId);
    if (!agent || !agent.activeOperations.has(entry.callId)) continue;
    agents.set(entry.agentId, {
      ...agent,
      activeOperations: new Map(agent.activeOperations).set(
        entry.callId,
        entry.result.operation as unknown as ActiveOperation,
      ),
    });
  }
  return { ...batch.world, agents };
}

function transitionIntent(
  entry: HostedOperationBatchEntry,
  proposal: OperationLifecycleTransitionResult["proposal"],
  phase: "start" | "tick",
  arrivalTick: number,
): InteractionIntent[] {
  return proposal.effects.flatMap((effect, effectIndex) =>
    effect.type === "reserve_occupancy"
      ? [
          {
            intentId: `${entry.agentId}:${entry.operation.callId}:${phase}:${effectIndex}`,
            agentId: entry.agentId,
            entityId: effect.entityId,
            interactionId: entry.operation.operationId,
            arrivalTick,
          },
        ]
      : [],
  );
}

function proposalForResult(
  result: HostedOperationAdvanceResult,
):
  | {
      readonly proposal: OperationLifecycleTransitionResult["proposal"];
      readonly phase: "start" | "tick";
    }
  | undefined {
  if (result.kind === "running" && result.proposal && result.phase) {
    return { proposal: result.proposal, phase: result.phase };
  }
  if (result.kind === "termination_ready" && result.preTerminationProposal) {
    return result.preTerminationProposal;
  }
  if (result.kind === "termination_pending" && result.pending.preTerminationProposal) {
    return result.pending.preTerminationProposal;
  }
  return undefined;
}

/**
 * 在同一 Tick 收集所有 hosted operation 生命周期提议，再以稳定顺序仲裁
 * 资源争用并提交。输入遍历顺序不会决定同 Tick 的占用赢家。
 */
export function advanceHostedOperationBatch(
  world: WorldState,
  registry: HostedOperationRuntimeRegistry,
  entries: readonly HostedOperationBatchEntry[],
): HostedOperationBatchResult {
  const ordered = [...entries].sort(
    (left, right) =>
      compareStableIds(left.agentId, right.agentId) ||
      compareStableIds(left.operation.callId, right.operation.callId),
  );
  const results = ordered.map((entry) => {
    const pending = world.pendingOperationTerminations?.get(entry.operation.callId);
    if (pending) {
      if (
        pending.operation.operationId !== entry.operation.operationId ||
        pending.operation.host.kind !== entry.operation.host.kind ||
        pending.operation.host.hostEntityId !== entry.operation.host.hostEntityId ||
        pending.operation.hostDefinition.kind !== entry.operation.hostDefinition.kind ||
        pending.operation.hostDefinition.hostDefinitionId !== entry.operation.hostDefinition.hostDefinitionId
      ) {
        return {
          entry,
          result: hostedTechnicalFailure(
            world,
            entry.operation,
            operationTechnicalFailure(
              "protocol",
              "operation_termination_retry_call_mismatch",
              `Pending termination for ${entry.operation.callId} does not match its active hosted call.`,
              false,
            ),
          ),
        };
      }
      if (pending.kind === "complete_pending") {
        return {
          entry,
          result: {
            kind: "termination_pending" as const,
            world,
            operation: pending.operation,
            events: [],
            pending: {
              outcome: "completed" as const,
              source: pending.source,
              operation: pending.operation,
              ...(pending.preTerminationProposal === undefined ? {} : { preTerminationProposal: pending.preTerminationProposal }),
            },
            failure: operationTechnicalFailure("plugin", "operation_completion_pending", "Operation completion is awaiting technical retry.", true),
          },
        };
      }
      return {
        entry,
        result: {
          kind: "termination_ready" as const,
          world,
          operation: pending.operation,
          events: [],
          transaction: pending.transaction,
        },
      };
    }
    return {
      entry,
      result: advanceHostedOperation(world, registry, entry.agentId, entry.operation),
    };
  });
  const intents = results.flatMap(({ entry, result }) => {
    const proposal = proposalForResult(result);
    return proposal
      ? transitionIntent(entry, proposal.proposal, proposal.phase, world.tick)
      : [];
  });
  const arbitration = arbitrateInteractionBatch(world, intents);
  const rejectedIntentIds = new Set(
    arbitration.decisions
      .filter((decision) => !decision.accepted)
      .map((decision) => decision.intentId),
  );
  let nextWorld =
    arbitration.randomState === world.randomState
      ? world
      : { ...world, randomState: arbitration.randomState };
  const events: DomainEvent[] = [];
  const processed = new Map<OperationCallId, HostedOperationAdvanceResult>();

  for (const record of arbitration.records) {
    if (record.contenderAgentIds.length < 2 || record.tieBreaker === null) continue;
    const winner = arbitration.decisions.find(
      (decision) =>
        decision.accepted &&
        decision.entityId === record.entityId &&
        decision.arrivalTick === record.arrivalTick,
    );
    if (!winner) {
      throw new Error(`Arbitration for ${record.entityId} has no winner`);
    }
    const written = appendDomainEvent(
      nextWorld,
      {
        type: "interaction_arbitrated",
        entityId: record.entityId,
        interactionId: winner.interactionId,
        contenders: record.contenderAgentIds,
        winnerAgentId: record.winnerAgentId,
        tieBreaker: record.tieBreaker,
      },
      {
        causationId: winner.intentId,
        correlationId: winner.intentId,
      },
    );
    nextWorld = written.world;
    events.push(written.event);
  }

  // Commit every accepted proposal before invoking loser failure handlers so
  // all lifecycle effects observe one arbitrated world state.
  for (const { entry, result } of results) {
    const proposal = proposalForResult(result);
    if (!proposal) {
      processed.set(entry.operation.callId, { ...result, world: nextWorld });
      continue;
    }
    const proposalIntents = transitionIntent(
      entry,
      proposal.proposal,
      proposal.phase,
      world.tick,
    );
    if (proposalIntents.some((intent) => rejectedIntentIds.has(intent.intentId))) {
      continue;
    }
    const committed = commitLifecycleTransition(
      nextWorld,
      registry,
      entry.operation,
      proposal.proposal,
      entry.operation.callId,
      proposal.phase,
    );
    if (committed.kind === "technical_failure") {
      processed.set(entry.operation.callId, committed);
      continue;
    }
    nextWorld = committed.world;
    events.push(...committed.events);
    if (result.kind === "termination_pending" && result.pending.preTerminationProposal) {
      processed.set(entry.operation.callId, {
        ...result,
        world: nextWorld,
        events: committed.events,
        pending: {
          outcome: result.pending.outcome,
          source: result.pending.source,
          operation: result.pending.operation,
        },
      });
      continue;
    }
    if (result.kind === "termination_ready" && result.preTerminationProposal) {
      processed.set(entry.operation.callId, {
        kind: "termination_ready",
        world: nextWorld,
        operation: result.operation,
        events: committed.events,
        transaction: result.transaction,
      });
      continue;
    }
    processed.set(entry.operation.callId, {
      ...result,
      world: nextWorld,
      events: committed.events,
    });
  }

  for (const { entry, result } of results) {
    const proposal = proposalForResult(result);
    if (!proposal) {
      if (!processed.has(entry.operation.callId)) {
        processed.set(entry.operation.callId, { ...result, world: nextWorld });
      }
      continue;
    }
    const proposalIntents = transitionIntent(
      entry,
      proposal.proposal,
      proposal.phase,
      world.tick,
    );
    if (!proposalIntents.some((intent) => rejectedIntentIds.has(intent.intentId))) {
      continue;
    }
    const rejected = arbitration.decisions.find(
      (decision) =>
        !decision.accepted &&
        proposalIntents.some((intent) => intent.intentId === decision.intentId),
    );
    if (!rejected || rejected.accepted) {
      processed.set(
        entry.operation.callId,
        hostedTechnicalFailure(
          nextWorld,
          result.operation,
          operationTechnicalFailure(
            "protocol",
            "operation_arbitration_decision_missing",
            `Operation ${entry.operation.callId} has no rejected arbitration decision.`,
            false,
          ),
        ),
      );
      continue;
    }
    const winner = arbitration.decisions.find(
      (decision) =>
        decision.accepted &&
        decision.entityId === rejected.entityId &&
        decision.arrivalTick === rejected.arrivalTick,
    );
    if (!winner) {
      processed.set(
        entry.operation.callId,
        hostedTechnicalFailure(
          nextWorld,
          result.operation,
          operationTechnicalFailure(
            "protocol",
            "operation_arbitration_winner_missing",
            `Operation ${entry.operation.callId} has no arbitration winner.`,
            false,
          ),
        ),
      );
      continue;
    }
    const mapped = mapOperationArbitrationFailure(
      {
        world: nextWorld,
        registry,
        agentId: entry.agentId,
        operation: result.operation,
      },
      {
        reasonCode: rejected.reasonCode,
        resourceEntityId: rejected.entityId,
        winnerAgentId: winner.agentId,
      },
    );
    if (mapped.kind === "technical_failure") {
      processed.set(
        entry.operation.callId,
        hostedTechnicalFailure(nextWorld, mapped.operation, mapped.failure),
      );
      continue;
    }
    const failed = failOperationLifecycle(
      {
        world: nextWorld,
        registry,
        agentId: entry.agentId,
        operation: mapped.operation,
      },
      mapped.failure,
      "arbitration_domain_failure",
    );
    if (failed.kind === "technical_failure") {
      processed.set(
        entry.operation.callId,
        hostedTechnicalFailure(nextWorld, failed.operation, failed.failure),
      );
      continue;
    }
    processed.set(entry.operation.callId, {
      kind: "termination_ready",
      world: nextWorld,
      operation: failed.operation,
      events: [],
      transaction: failed.transaction,
    });
  }

  // Validate and commit every terminal proposal as one transaction. A failure
  // therefore leaves every terminal call active and produces no partial
  // cleanup/result effects for this batch.
  const terminalEntries = ordered.flatMap((entry) => {
    const prepared = processed.get(entry.operation.callId);
    return prepared?.kind === "termination_ready"
      ? [{ entry, prepared }]
      : [];
  });
  const hasTechnicalFailure = ordered.some((entry) => {
    const result = processed.get(entry.operation.callId);
    return result?.kind === "technical_failure";
  });
  const completePendingEntries = ordered.flatMap((entry) => {
    const prepared = processed.get(entry.operation.callId);
    return prepared?.kind === "termination_pending"
      ? [{ entry, prepared }]
      : [];
  });
  const deferTerminations = hasTechnicalFailure || completePendingEntries.length > 0;
  if (deferTerminations && (terminalEntries.length > 0 || completePendingEntries.length > 0)) {
    for (const { entry, prepared } of terminalEntries) {
      const pendingTerminations = new Map(
        nextWorld.pendingOperationTerminations ?? [],
      );
      pendingTerminations.set(entry.operation.callId, {
        agentId: entry.agentId,
        operation: prepared.operation,
        kind: "transaction_ready",
        transaction: prepared.transaction,
      });
      nextWorld = {
        ...nextWorld,
        pendingOperationTerminations: pendingTerminations,
      };
      processed.set(
        entry.operation.callId,
        hostedTechnicalFailure(
          nextWorld,
          prepared.operation,
          operationTechnicalFailure(
            "protocol",
            "operation_batch_deferred_by_technical_failure",
            "Terminal operations were deferred because another operation in the batch failed technically.",
            true,
          ),
        ),
      );
    }
    for (const { entry, prepared } of completePendingEntries) {
      const pendingTerminations = new Map(nextWorld.pendingOperationTerminations ?? []);
      pendingTerminations.set(entry.operation.callId, {
        agentId: entry.agentId,
        operation: prepared.pending.operation,
        kind: "complete_pending",
        source: prepared.pending.source,
        ...(prepared.pending.preTerminationProposal === undefined ? {} : { preTerminationProposal: prepared.pending.preTerminationProposal }),
      });
      nextWorld = { ...nextWorld, pendingOperationTerminations: pendingTerminations };
    }
  }
  if (terminalEntries.length > 0 && !deferTerminations) {
    const terminated = commitHostedOperationTerminations(
      nextWorld,
      registry,
      terminalEntries.map(({ prepared }) => ({
        transaction: prepared.transaction,
        operation: prepared.operation,
      })),
    );
    if (terminated.kind === "technical_failure") {
      for (const { entry, prepared } of terminalEntries) {
        const pendingTerminations = new Map(
          nextWorld.pendingOperationTerminations ?? [],
        );
        pendingTerminations.set(entry.operation.callId, {
          agentId: entry.agentId,
          operation: prepared.operation,
          kind: "transaction_ready",
          transaction: prepared.transaction,
        });
        nextWorld = {
          ...nextWorld,
          pendingOperationTerminations: pendingTerminations,
        };
        processed.set(
          entry.operation.callId,
          hostedTechnicalFailure(
            nextWorld,
            prepared.operation,
            terminated.failure,
            prepared.events,
          ),
        );
      }
    } else {
      nextWorld = terminated.world;
      events.push(...terminated.events);
      for (const { entry, prepared } of terminalEntries) {
        const pendingTerminations = new Map(
          nextWorld.pendingOperationTerminations ?? [],
        );
        pendingTerminations.delete(entry.operation.callId);
        nextWorld = {
          ...nextWorld,
          pendingOperationTerminations: pendingTerminations,
        };
        processed.set(entry.operation.callId, {
          ...prepared,
          world: nextWorld,
          events: [...prepared.events, ...terminated.events],
        });
      }
    }
  }
  return {
    world: nextWorld,
    events,
    results: entries.map((entry) => ({
      agentId: entry.agentId,
      callId: entry.operation.callId,
      result:
        processed.get(entry.operation.callId) ??
        hostedTechnicalFailure(
          world,
          entry.operation,
          operationTechnicalFailure(
            "protocol",
            "operation_batch_result_missing",
            `Operation ${entry.operation.callId} did not produce a batch result.`,
            false,
          ),
        ),
    })),
  };
}

/**
 * 推进一个已经绑定宿主并锁定时长的 W1-IF operation 调用。
 * 终态只返回待提交事务；P2 负责把清理、效果和结果原子提交。
 */
export function advanceHostedOperation(
  world: WorldState,
  registry: HostedOperationRuntimeRegistry,
  agentId: AgentId,
  operation: OperationRuntimeCall,
): HostedOperationAdvanceResult {
  if (world.mode !== "RUNNING") {
    return { kind: "not_advanced", world, operation, events: [] };
  }
  if (
    !Number.isSafeInteger(operation.progressTicks) ||
    operation.progressTicks < 0
  ) {
    return hostedTechnicalFailure(
      world,
      operation,
      operationTechnicalFailure(
        "protocol",
        "operation_progress_invalid",
        `Operation ${operation.callId} has invalid progress.`,
        false,
      ),
    );
  }
  if (
    operation.duration.kind === "fixed" &&
    (!Number.isSafeInteger(operation.duration.totalTicks) ||
      operation.duration.totalTicks < ZERO_TICKS)
  ) {
    return hostedTechnicalFailure(
      world,
      operation,
      operationTechnicalFailure(
        "protocol",
        "operation_duration_invalid",
        `Operation ${operation.callId} has an invalid locked duration.`,
        false,
      ),
    );
  }
  if (
    operation.firstStepState === "pending" &&
    operation.progressTicks !== 0
  ) {
    return hostedTechnicalFailure(
      world,
      operation,
      operationTechnicalFailure(
        "protocol",
        "operation_pending_with_progress",
        `Operation ${operation.callId} has progress before its first step.`,
        false,
      ),
    );
  }
  if (
    operation.duration.kind === "fixed" &&
    operation.progressTicks > operation.duration.totalTicks
  ) {
    return hostedTechnicalFailure(
      world,
      operation,
      operationTechnicalFailure(
        "protocol",
        "operation_progress_exceeds_duration",
        `Operation ${operation.callId} exceeds its locked duration.`,
        false,
      ),
    );
  }
  if (
    operation.duration.kind === "fixed" &&
    operation.firstStepState === "started" &&
    operation.progressTicks === operation.duration.totalTicks
  ) {
    return completeHostedOperation(
      world,
      registry,
      agentId,
      operation,
      [],
      "duration_elapsed",
    );
  }

  // 固定零 Tick 调用仍必须先经过 start，才能执行首步世界校验和
  // 生命周期提议；start 完成后在同一批次直接进入 complete，进度保持为 0。
  const immediate =
    operation.duration.kind === "fixed" &&
    operation.duration.totalTicks === ZERO_TICKS;
  const nextProgress = immediate
    ? operation.progressTicks
    : operation.progressTicks + 1;
  if (!Number.isSafeInteger(nextProgress)) {
    return hostedTechnicalFailure(
      world,
      operation,
      operationTechnicalFailure(
        "protocol",
        "operation_progress_overflow",
        `Operation ${operation.callId} progress cannot advance safely.`,
        false,
      ),
    );
  }

  const lifecycleInput = { world, registry, agentId, operation };
  const step =
    operation.firstStepState === "pending"
      ? startOperationLifecycle(lifecycleInput)
      : tickOperationLifecycle(lifecycleInput);
  if (step.kind === "technical_failure") {
    return hostedTechnicalFailure(world, step.operation, step.failure);
  }
  if (step.kind === "termination_ready") {
    return {
      kind: "termination_ready",
      world,
      operation: step.operation,
      events: [],
      transaction: step.transaction,
    };
  }

  const advancedOperation = step.operation;
  let evaluationWorld = world;
  const events: readonly DomainEvent[] = [];
  let transitionProposal: HostedOperationRunningResult["proposal"];
  let transitionPhase: HostedOperationRunningResult["phase"];
  if (step.kind === "transition") {
    transitionProposal = step.proposal;
    transitionPhase = operation.firstStepState === "pending" ? "start" : "tick";
    const projected = projectLifecycleProposal(
      world,
      registry,
      operation,
      step.proposal,
      transitionPhase,
    );
    if (projected.kind === "technical_failure") return projected;
    evaluationWorld = projected.world;
  }

  const progressed = { ...advancedOperation, progressTicks: nextProgress };

  if (immediate && operation.firstStepState === "pending") {
    const completed = completeHostedOperation(
      evaluationWorld,
      registry,
      agentId,
      progressed,
      [],
      "duration_elapsed",
      transitionProposal === undefined || transitionPhase === undefined
        ? undefined
        : { proposal: transitionProposal, phase: transitionPhase },
    );
    return { ...completed, world, events: [] };
  }

  if (step.kind === "completion_signal") {
    if (
      progressed.duration.kind === "fixed" &&
      progressed.progressTicks !== progressed.duration.totalTicks
    ) {
      return hostedTechnicalFailure(
        world,
        operation,
        operationTechnicalFailure(
          "protocol",
          "fixed_operation_completed_early",
          `Fixed operation ${operation.callId} completed before its locked duration.`,
          false,
        ),
      );
    }
    const completed = completeHostedOperation(
      evaluationWorld,
      registry,
      agentId,
      progressed,
      [],
      progressed.duration.kind === "fixed"
        ? "duration_elapsed"
        : "operation_signalled_completion",
      transitionProposal === undefined || transitionPhase === undefined
        ? undefined
        : { proposal: transitionProposal, phase: transitionPhase },
    );
    return { ...completed, world, events: [] };
  }

  if (
    progressed.duration.kind === "fixed" &&
    progressed.progressTicks === progressed.duration.totalTicks
  ) {
    const completed = completeHostedOperation(
      evaluationWorld,
      registry,
      agentId,
      progressed,
      [],
      "duration_elapsed",
      transitionProposal === undefined || transitionPhase === undefined
        ? undefined
        : { proposal: transitionProposal, phase: transitionPhase },
    );
    return { ...completed, world, events: [] };
  }

  return {
    kind: "running",
    world,
    operation: progressed,
    events,
    ...(transitionProposal === undefined || transitionPhase === undefined
      ? {}
      : { proposal: transitionProposal, phase: transitionPhase }),
  };
}
