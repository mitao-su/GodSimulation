import {
  CheckpointIdSchema,
  DecisionIdentitySchema,
  ModelDecisionProposalSchema,
  TechnicalFailureSchema,
  verifySimulationRulesLock,
  WorldCommandSchema,
  type DecisionIdentity,
  type DecisionPromptInput,
  type DomainEvent,
  type CheckpointId,
  type ModelDecisionProposal,
  type ModelDecisionResult,
  type SimulationRulesLock,
  type TechnicalFailure,
  type WorldCommand,
  type WorldSnapshotCurrent,
  type WorldSnapshot,
  type WorldView,
} from "@god-sim/protocol";
import type { GamePlugin } from "@god-sim/plugin-sdk";

import {
  acceptDecisionResult,
  recordDecisionFailure,
  requestDecisions,
  retryDecisionRequest,
  type DecisionRequestSpec,
} from "../decision/decision-gate";
import { recordFuseResults } from "../execution/operation-lifecycle";
import { retryPendingHostedOperationTerminations } from "../execution/action-runner";
import {
  applyReleasePolicy,
  releaseDecisionCycle,
  type DecisionReleaseTransition,
} from "../decision/release-policy";
import {
  loadWorldDefinition,
  type InitialPerceptionSeed,
} from "../map/map-loader";
import {
  recordPerceptionCandidates,
  type PerceptionCandidate,
} from "../perception/perception-recorder";
import type { WorldState } from "../world/world-state";
import { appendDomainEvent } from "./event-writer";
import {
  createSimulationRegistry,
  type SimulationRegistry,
} from "./simulation-registry";
import { assertSnapshotCausality } from "./snapshot-causality";
import { projectWorldSnapshot } from "./snapshot-projector";
import { restoreWorldSnapshot } from "./snapshot-restorer";
import {
  refreshAllPerceptions,
  runTickPipeline,
  type DecisionNeed,
} from "./tick-pipeline";
import { projectWorldView } from "./view-projector";
import { OperationTechnicalFailureError } from "../execution/operation-failure-classifier";

export interface SimulationOptions {
  readonly worldDefinition: unknown;
  readonly plugins: readonly GamePlugin[];
  readonly simulationRulesLock: SimulationRulesLock;
  readonly reviewRequired?: boolean;
  readonly seed?: number;
  readonly pluginLockHash?: string;
  readonly now?: () => string;
}

export interface SimulationRestoreOptions {
  readonly snapshot: WorldSnapshot;
  readonly worldDefinition: unknown;
  readonly plugins: readonly GamePlugin[];
  readonly simulationRulesLock: SimulationRulesLock;
  readonly now?: () => string;
}

export interface AdoptedDecision {
  readonly identity: DecisionIdentity;
  readonly proposal: ModelDecisionProposal;
}

export interface BufferResult {
  readonly accepted: boolean;
  readonly reason: string;
}

export interface SimulationCheckpoint {
  readonly checkpointId: CheckpointId;
  readonly events: readonly DomainEvent[];
  readonly snapshot: WorldSnapshotCurrent;
}

export interface SimulationEngine {
  dispatch(command: WorldCommand): BufferResult;
  acceptDecision(decision: AdoptedDecision): BufferResult;
  reportDecisionFailure(failure: TechnicalFailure): BufferResult;
  reportTechnicalFailure(failure: TechnicalFailure): BufferResult;
  tick(): WorldView;
  getView(): WorldView;
  getPendingDecisionInputs(): readonly DecisionPromptInput[];
  prepareCheckpoint(): SimulationCheckpoint;
  acknowledgeCheckpoint(checkpointId: CheckpointId): BufferResult;
  createSnapshot(): WorldSnapshotCurrent;
}

function identitiesMatch(expected: DecisionIdentity, actual: DecisionIdentity): boolean {
  return (
    expected.requestId === actual.requestId &&
    expected.agentId === actual.agentId &&
    expected.worldId === actual.worldId &&
    expected.worldVersion === actual.worldVersion &&
    expected.decisionCycleId === actual.decisionCycleId &&
    expected.schemaVersion === actual.schemaVersion &&
    expected.pluginLockHash === actual.pluginLockHash &&
    expected.retryOfRequestId === actual.retryOfRequestId
  );
}

function initialPerceptionCandidate(seed: InitialPerceptionSeed): PerceptionCandidate {
  if (seed.kind === "memory") {
    return {
      agentId: seed.agentId,
      observationKind: "memory",
      summary: seed.summary,
      relatedEntityId: null,
      subject: { kind: "memory", memoryId: seed.memoryId },
    };
  }
  return {
    agentId: seed.agentId,
    observationKind: "memory",
    summary: seed.summary,
    relatedEntityId: seed.entityId,
    subject: {
      kind: "object",
      value: {
        entityId: seed.entityId,
        displayName: seed.displayName,
        status: "remembered",
        summary: seed.summary,
        observable: {},
        interactionAvailability: [],
        position: seed.position,
        observedAtTick: 0,
      },
    },
  };
}

function initialPerceptionMetadata(candidate: PerceptionCandidate) {
  const subjectId =
    candidate.subject.kind === "memory"
      ? candidate.subject.memoryId
      : candidate.subject.kind === "object"
        ? candidate.subject.value.entityId
        : candidate.subject.value.agentId;
  const causationId = `initial-perception:${candidate.agentId}:${candidate.subject.kind}:${subjectId}`;
  return { causationId, correlationId: causationId };
}

class DeterministicSimulationEngine implements SimulationEngine {
  #world: WorldState;
  readonly #registry: SimulationRegistry;
  readonly #commandQueue: WorldCommand[] = [];
  readonly #decisionQueue = new Map<string, AdoptedDecision>();
  #eventOutbox: DomainEvent[] = [];
  #preparedCheckpoint: {
    readonly value: SimulationCheckpoint;
    readonly eventCount: number;
  } | null = null;
  #recentEvents: DomainEvent[] = [];
  readonly #now: () => string;
  #revision = 0;
  #stopped = false;

  constructor(
    world: WorldState,
    registry: SimulationRegistry,
    initialPerceptions: readonly InitialPerceptionSeed[] | null,
    now: () => string,
  ) {
    this.#world = world;
    this.#registry = registry;
    this.#now = now;

    if (initialPerceptions === null) {
      this.#revision = 1;
      return;
    }
    const initialized = recordPerceptionCandidates(
      this.#world,
      initialPerceptions.map(initialPerceptionCandidate),
      initialPerceptionMetadata,
    );
    this.#world = initialized.world;
    this.#recordEvents(initialized.events);
    const perception = refreshAllPerceptions(this.#world, this.#registry);
    this.#world = perception.world;
    this.#recordEvents(perception.events);
    this.#requestDecisionCycle(
      [...this.#world.agents.keys()].map((agentId) => ({
        agentId,
        reason: { code: "initial_goal", summary: "Choose a first goal" },
      })),
    );
    this.#revision = 1;
  }

  dispatch(commandInput: WorldCommand): BufferResult {
    const parsed = WorldCommandSchema.safeParse(commandInput);
    if (!parsed.success) return { accepted: false, reason: parsed.error.message };
    if (parsed.data.worldId !== this.#world.id) {
      return { accepted: false, reason: `Command targets ${parsed.data.worldId}, not ${this.#world.id}` };
    }
    this.#commandQueue.push(parsed.data);
    return { accepted: true, reason: "Command queued" };
  }

  acceptDecision(decisionInput: AdoptedDecision): BufferResult {
    const identity = DecisionIdentitySchema.safeParse(decisionInput.identity);
    const proposal = ModelDecisionProposalSchema.safeParse(decisionInput.proposal);
    if (!identity.success || !proposal.success) {
      return { accepted: false, reason: "Adopted decision failed schema validation" };
    }
    const cycle = this.#world.decisionCycle;
    const request = cycle?.requests.get(identity.data.agentId);
    if (!request || !identitiesMatch(request.identity, identity.data)) {
      return { accepted: false, reason: "Adopted decision does not match an active request" };
    }
    if (request.acceptedProposal !== null) {
      return { accepted: false, reason: `Request ${identity.data.requestId} is already ready` };
    }
    if (request.failure !== null) {
      return { accepted: false, reason: `Request ${identity.data.requestId} has failed` };
    }
    if (this.#decisionQueue.has(identity.data.requestId)) {
      return { accepted: false, reason: `Request ${identity.data.requestId} is already buffered` };
    }
    const validation = acceptDecisionResult(this.#world, {
      ...identity.data,
      proposal: proposal.data,
    }, this.#registry);
    if (!validation.accepted) {
      return {
        accepted: false,
        reason: validation.reason ?? "Adopted decision is invalid",
      };
    }
    const decision: AdoptedDecision = {
      identity: identity.data,
      proposal: proposal.data,
    };
    this.#decisionQueue.set(identity.data.requestId, decision);
    return { accepted: true, reason: "Decision buffered" };
  }

  reportDecisionFailure(failure: TechnicalFailure): BufferResult {
    try {
      this.#world = recordDecisionFailure(this.#world, failure);
      this.#revision += 1;
      return { accepted: true, reason: "Decision failure recorded" };
    } catch (error) {
      return { accepted: false, reason: error instanceof Error ? error.message : String(error) };
    }
  }

  reportTechnicalFailure(failureInput: TechnicalFailure): BufferResult {
    const failure = TechnicalFailureSchema.safeParse(failureInput);
    if (!failure.success) {
      return { accepted: false, reason: `Technical failure is invalid: ${failure.error.message}` };
    }
    this.#world = {
      ...this.#world,
      version: this.#world.version + 1,
      mode: "TECHNICALLY_BLOCKED",
      suspendedMode:
        this.#world.mode === "TECHNICALLY_BLOCKED"
          ? this.#world.suspendedMode
          : this.#world.mode,
      technicalFailure: failure.data,
    };
    this.#revision += 1;
    return { accepted: true, reason: "Technical failure recorded" };
  }

  tick(): WorldView {
    try {
      return this.#tickInternal();
    } catch (error) {
      if (!(error instanceof OperationTechnicalFailureError)) throw error;
      if (error.committed) {
        this.#world = error.committed.world;
        this.#recordEvents(error.committed.events);
      }
      const recorded = this.reportTechnicalFailure({
        id: `failure:operation:${this.#world.lastEventSequence + 1}`,
        category: error.failure.category,
        code: error.failure.code,
        message: error.failure.message,
        retryable: error.failure.retryable,
        occurredAtRealTime: this.#now(),
      });
      if (!recorded.accepted) throw new Error(recorded.reason);
      return this.getView();
    }
  }

  #tickInternal(): WorldView {
    if (this.#stopped) return this.getView();
    const before = this.#world;
    const wasRunning = before.mode === "RUNNING";
    const eventCount = this.#eventOutbox.length;

    this.#processCommands();
    this.#commitBufferedDecisions();

    if (wasRunning && this.#world.mode === "RUNNING" && !this.#stopped) {
      const result = runTickPipeline(this.#world, this.#registry);
      this.#world = result.world;
      this.#recordEvents(result.events);
      if (result.decisionNeeds.length > 0) this.#requestDecisionCycle(result.decisionNeeds);
    }

    if (this.#world !== before || this.#eventOutbox.length !== eventCount) this.#revision += 1;
    return this.getView();
  }

  getView(): WorldView {
    return projectWorldView(this.#world, this.#registry, this.#revision, this.#recentEvents);
  }

  getPendingDecisionInputs(): readonly DecisionPromptInput[] {
    const cycle = this.#world.decisionCycle;
    if (!cycle) return [];
    return cycle.requestedAgentIds.flatMap((agentId) => {
      const request = cycle.requests.get(agentId);
      if (
        !request ||
        request.acceptedProposal !== null ||
        request.failure !== null ||
        this.#decisionQueue.has(request.identity.requestId)
      ) {
        return [];
      }
      return [request.promptInput];
    });
  }

  prepareCheckpoint(): SimulationCheckpoint {
    if (this.#preparedCheckpoint) return this.#preparedCheckpoint.value;
    const snapshot = projectWorldSnapshot(this.#world);
    assertSnapshotCausality(snapshot);
    const value: SimulationCheckpoint = {
      checkpointId: CheckpointIdSchema.parse(
        `checkpoint:${snapshot.worldId}:${snapshot.worldVersion}:${snapshot.lastEventSequence}`,
      ),
      events: [...this.#eventOutbox],
      snapshot,
    };
    this.#preparedCheckpoint = {
      value,
      eventCount: value.events.length,
    };
    return value;
  }

  acknowledgeCheckpoint(checkpointId: CheckpointId): BufferResult {
    const prepared = this.#preparedCheckpoint;
    if (!prepared) {
      return { accepted: false, reason: "No checkpoint is pending acknowledgement" };
    }
    if (prepared.value.checkpointId !== checkpointId) {
      return {
        accepted: false,
        reason: `Checkpoint ${checkpointId} does not match the pending checkpoint`,
      };
    }
    const prefixMatches = prepared.value.events.every(
      (event, index) => this.#eventOutbox[index]?.eventId === event.eventId,
    );
    if (!prefixMatches) {
      return {
        accepted: false,
        reason: `Checkpoint ${checkpointId} Event prefix no longer matches the buffer`,
      };
    }
    this.#eventOutbox = this.#eventOutbox.slice(prepared.eventCount);
    this.#preparedCheckpoint = null;
    return { accepted: true, reason: `Checkpoint ${checkpointId} acknowledged` };
  }

  createSnapshot(): WorldSnapshotCurrent {
    return projectWorldSnapshot(this.#world);
  }

  #recordEvents(events: readonly DomainEvent[]): void {
    if (events.length === 0) return;
    this.#eventOutbox.push(...events);
    this.#recentEvents = [...this.#recentEvents, ...events].slice(-50);
  }

  #requestDecisionCycle(needs: readonly DecisionNeed[]): void {
    if (needs.length === 0) return;
    // 先把世界切入冻结形状，再确认 operation 的熔断回执。Hosted
    // operation 只能在冻结检查点读取回执，模型请求随后才会被构造。
    const frozenWorld =
      this.#world.mode === "RUNNING"
        ? { ...this.#world, mode: "THINKING" as const }
        : this.#world;
    const fuseCausationId = `fuse:${this.#world.id}:${this.#world.tick}`;
    const fused = recordFuseResults(
      frozenWorld,
      this.#registry,
      needs.map((need) => need.agentId),
      {
        causationId: fuseCausationId,
        correlationId: fuseCausationId,
      },
    );
    this.#world = fused.world;
    this.#recordEvents(fused.events);
    const specs: DecisionRequestSpec[] = needs.map((need) => ({
      agentId: need.agentId,
      reason: need.reason,
    }));
    const transition = requestDecisions(this.#world, specs);
    this.#world = transition.world;
    const cycle = this.#world.decisionCycle!;
    const events: DomainEvent[] = [];
    for (const agentId of cycle.requestedAgentIds) {
      const request = cycle.requests.get(agentId);
      if (!request) throw new Error(`Missing decision request for ${agentId}`);
      const written = appendDomainEvent(
        this.#world,
        {
          type: "decision_requested",
          agentId,
          requestId: request.identity.requestId,
          decisionCycleId: cycle.id,
          reasonCode: request.promptInput.decisionReason.code,
        },
        {
          causationId: request.identity.requestId,
          correlationId: cycle.id,
        },
      );
      this.#world = written.world;
      events.push(written.event);
    }
    this.#recordEvents(events);
  }

  #processCommands(): void {
    const commands = this.#commandQueue.splice(0);
    for (const command of commands) {
      if (
        command.type !== "set_review_mode" &&
        command.type !== "retry_technical_failure" &&
        command.expectedWorldVersion !== this.#world.version
      ) {
        throw new Error(
          `Command ${command.commandId} expected world version ${command.expectedWorldVersion}, found ${this.#world.version}`,
        );
      }
      switch (command.type) {
        case "release_execution": {
          if (this.#world.mode !== "READY_FOR_RELEASE" || !this.#world.decisionCycle) {
            throw new Error("The world is not ready for release");
          }
          const cycleId = this.#world.decisionCycle.id;
          const released = this.#runRelease(
            cycleId,
            false,
            command.commandId,
            () => releaseDecisionCycle(this.#world, this.#registry),
          );
          this.#world = released.world;
          this.#recordEvents(released.events);
          this.#recordWorldReleased(cycleId, false, command.commandId);
          if (released.decisionNeeds && released.decisionNeeds.length > 0) {
            this.#requestDecisionCycle(released.decisionNeeds);
          }
          break;
        }
        case "set_review_mode": {
          this.#world = {
            ...this.#world,
            version: this.#world.version + 1,
            reviewRequired: command.enabled,
          };
          if (this.#world.mode === "TECHNICALLY_BLOCKED") break;
          const cycleId = this.#world.decisionCycle?.id;
          const released = this.#runRelease(
            cycleId ?? null,
            true,
            command.commandId,
            () => applyReleasePolicy(this.#world, this.#registry),
          );
          if (
            cycleId &&
            released.world.mode === "RUNNING" &&
            this.#world.mode !== "RUNNING"
          ) {
            this.#world = released.world;
            this.#recordEvents(released.events);
            this.#recordWorldReleased(cycleId, true, command.commandId);
          } else {
            this.#world = released.world;
            this.#recordEvents(released.events);
          }
          if (released.decisionNeeds && released.decisionNeeds.length > 0) {
            this.#requestDecisionCycle(released.decisionNeeds);
          }
          break;
        }
        case "retry_decision": {
          this.#world = retryDecisionRequest(this.#world, command.requestId);
          const request = [...this.#world.decisionCycle!.requests.values()].find(
            (candidate) => candidate.identity.retryOfRequestId === command.requestId,
          );
          if (!request) throw new Error(`Retry did not create a request for ${command.requestId}`);
          const written = appendDomainEvent(
            this.#world,
            {
              type: "decision_requested",
              agentId: request.identity.agentId,
              requestId: request.identity.requestId,
              decisionCycleId: request.identity.decisionCycleId,
              reasonCode: request.promptInput.decisionReason.code,
            },
            {
              causationId: command.commandId,
              correlationId: request.identity.decisionCycleId,
            },
          );
          this.#world = written.world;
          this.#recordEvents([written.event]);
          break;
        }
        case "retry_technical_failure": {
          const failure = this.#world.technicalFailure;
          if (
            this.#world.mode !== "TECHNICALLY_BLOCKED" ||
            !failure ||
            failure.id !== command.failureId
          ) {
            throw new Error(`Technical failure ${command.failureId} is not active`);
          }
          if (!failure.retryable) {
            throw new Error(`Technical failure ${command.failureId} is not retryable`);
          }
          const suspendedMode = this.#world.suspendedMode;
          if (!suspendedMode) {
            throw new Error(`Technical failure ${command.failureId} has no suspended mode`);
          }
          const retried = retryPendingHostedOperationTerminations(
            this.#world,
            this.#registry,
          );
          if (retried.kind === "technical_failure") {
            throw new OperationTechnicalFailureError(retried.failure);
          }
          this.#world = retried.world;
          this.#recordEvents(retried.events);
          const recovered = {
            ...this.#world,
            version: this.#world.version + 1,
            mode: suspendedMode,
            suspendedMode: null,
            technicalFailure: null,
          };
          this.#world = recovered;
          if (retried.agentIds.length > 0) {
            this.#requestDecisionCycle(
              retried.agentIds.map((agentId) => ({
                agentId,
                reason: {
                  code: "operation_terminated",
                  summary: "Hosted operation terminated after retry",
                },
              })),
            );
            break;
          }
          const cycleId = recovered.decisionCycle?.id;
          const released = this.#runRelease(
            cycleId ?? null,
            true,
            command.commandId,
            () => applyReleasePolicy(recovered, this.#registry),
          );
          if (
            cycleId &&
            released.world.mode === "RUNNING" &&
            recovered.mode !== "RUNNING"
          ) {
            this.#world = released.world;
            this.#recordEvents(released.events);
            this.#recordWorldReleased(cycleId, true, command.commandId);
          } else {
            this.#world = released.world;
            this.#recordEvents(released.events);
          }
          if (released.decisionNeeds && released.decisionNeeds.length > 0) {
            this.#requestDecisionCycle(released.decisionNeeds);
          }
          break;
        }
        case "stop_session":
          this.#stopped = true;
          break;
      }
    }
  }

  #commitBufferedDecisions(): void {
    if (this.#decisionQueue.size === 0) return;
    const cycle = this.#world.decisionCycle;
    if (!cycle) throw new Error("Buffered decisions have no active cycle");
    const events: DomainEvent[] = [];
    for (const agentId of cycle.requestedAgentIds) {
      const request = cycle.requests.get(agentId);
      const adopted = request ? this.#decisionQueue.get(request.identity.requestId) : undefined;
      if (!request || !adopted) continue;
      const result: ModelDecisionResult = {
        ...adopted.identity,
        proposal: adopted.proposal,
      };
      const accepted = acceptDecisionResult(this.#world, result, this.#registry);
      if (!accepted.accepted) throw new Error(accepted.reason ?? "Decision was rejected");
      this.#world = accepted.world;
      const written = appendDomainEvent(
        this.#world,
        {
          type: "decision_accepted",
          agentId,
          requestId: result.requestId,
          decision: result.proposal,
        },
        {
          causationId: result.requestId,
          correlationId: result.decisionCycleId,
        },
      );
      this.#world = written.world;
      events.push(written.event);
      this.#decisionQueue.delete(result.requestId);
    }
    this.#recordEvents(events);

    const cycleId = this.#world.decisionCycle?.id;
    const released = this.#runRelease(
      cycleId ?? null,
      true,
      cycleId ? `release:${cycleId}` : "release:auto",
      () => applyReleasePolicy(this.#world, this.#registry),
    );
    if (
      cycleId &&
      released.world.mode === "RUNNING" &&
      this.#world.mode !== "RUNNING"
    ) {
      this.#world = released.world;
      this.#recordEvents(released.events);
      this.#recordWorldReleased(cycleId, true, `release:${cycleId}`);
    } else {
      this.#world = released.world;
      this.#recordEvents(released.events);
    }
    if (released.decisionNeeds && released.decisionNeeds.length > 0) {
      this.#requestDecisionCycle(released.decisionNeeds);
    }
  }

  #recordWorldReleased(cycleId: string, automatic: boolean, causationId: string): void {
    const written = appendDomainEvent(
      this.#world,
      { type: "world_released", decisionCycleId: cycleId, automatic },
      { causationId, correlationId: cycleId },
    );
    this.#world = written.world;
    this.#recordEvents([written.event]);
  }

  #runRelease(
    cycleId: string | null,
    automatic: boolean,
    causationId: string,
    release: () => DecisionReleaseTransition,
  ): DecisionReleaseTransition {
    try {
      return release();
    } catch (error) {
      if (!(error instanceof OperationTechnicalFailureError) || !error.committed) {
        throw error;
      }
      this.#world = error.committed.world;
      this.#recordEvents(error.committed.events);
      if (cycleId && this.#world.mode === "RUNNING") {
        this.#recordWorldReleased(cycleId, automatic, causationId);
      }
      throw new OperationTechnicalFailureError(error.failure, {
        world: this.#world,
        events: [],
      });
    }
  }
}

export function createSimulation(options: SimulationOptions): SimulationEngine {
  const simulationRulesLock = verifySimulationRulesLock(
    options.simulationRulesLock,
  );
  const registry = createSimulationRegistry(options.plugins);
  const loaded = loadWorldDefinition(options.worldDefinition, registry, {
    simulationRulesLock,
    ...(options.reviewRequired === undefined
      ? {}
      : { reviewRequired: options.reviewRequired }),
    ...(options.seed === undefined ? {} : { seed: options.seed }),
    ...(options.pluginLockHash === undefined
      ? {}
      : { pluginLockHash: options.pluginLockHash }),
  });
  return new DeterministicSimulationEngine(
    loaded.world,
    registry,
    loaded.initialPerceptions,
    options.now ?? (() => new Date().toISOString()),
  );
}

export function restoreSimulation(options: SimulationRestoreOptions): SimulationEngine {
  const simulationRulesLock = verifySimulationRulesLock(
    options.simulationRulesLock,
  );
  const registry = createSimulationRegistry(options.plugins);
  const world = restoreWorldSnapshot(
    options.snapshot,
    registry,
    options.worldDefinition,
    simulationRulesLock,
  );
  return new DeterministicSimulationEngine(
    world,
    registry,
    null,
    options.now ?? (() => new Date().toISOString()),
  );
}
