import { z } from "zod";

import {
  assertHostedOperationContract,
  mapOperationArbitrationFailure,
  type AgentDefinition,
  type AgentOperationDefinition,
  type HostedOperationDomainFailureDefinition,
  type OperationStartResult,
} from "@god-sim/plugin-sdk";
import {
  compareStableIds,
  OperationHostDefinitionIdSchema,
  OperationIdSchema,
  OperationManualSchema,
  type JsonObject,
  type OperationId,
  type OperationHostReference,
  type OperationTechnicalFailure,
} from "@god-sim/protocol";

import {
  EMPTY_OPERATION_STATE_SCHEMA,
  EMPTY_RESULT_SCHEMA,
  ENTITY_TARGET_ARGUMENTS_SCHEMA,
} from "./core/core-operation-helpers";
import {
  MoveOperationResultSchema,
  createMoveOperation,
} from "./core/move-operation";
import {
  HostedMoveOperationResultSchema,
  accumulateHostedMoveObservations,
  initialHostedMoveState,
  hostedMoveCleanupEffects,
  tickHostedMove,
} from "./core/hosted-move-operation";
import { HostedMoveOperationStateSchema } from "./core/hosted-move-state";
import { createObserveOperation } from "./core/observe-operation";
import {
  WaitOperationArgumentsSchema,
  createWaitOperation,
} from "./core/wait-operation";
import type {
  HostedOperationRuntime,
  OperationRuntimeContext,
  OperationRuntimeCall,
  RegisteredOperation,
} from "./operation-runtime";

type UnboundAgentOperationRuntime = Omit<
  HostedOperationRuntime,
  "host" | "manual" | "ownerPluginId"
>;

function invalidOperationCallBinding(message: string): OperationTechnicalFailure {
  return {
    kind: "technical_failure",
    category: "protocol",
    code: "invalid_operation_call_binding",
    message,
    retryable: false,
  };
}

const FailureDetailsSchema = z.object({}).strict();
const ThinkOperationArgumentsSchema = z.object({}).strict();
const ZERO_TICKS = 0;

function agentOperationMounts(
  definition: AgentDefinition,
): readonly AgentOperationDefinition[] {
  if (!Array.isArray(definition.operations)) {
    throw new Error(`Agent ${definition.id} requires an operation mount table`);
  }
  return definition.operations;
}

function hostedFailures(
  operation: RegisteredOperation,
): readonly HostedOperationDomainFailureDefinition[] {
  return operation.domainFailures.map((failure) => ({
    ...failure,
    detailsSchema: FailureDetailsSchema,
    resultSchema: operation.resultSchema,
  }));
}

function startFailure(
  operation: RegisteredOperation,
  reasonCode: string,
): OperationStartResult {
  if (!operation.domainFailures.some((failure) => failure.code === reasonCode)) {
    return {
      kind: "technical_failure",
      category: "plugin",
      code: "undeclared_domain_failure",
      message: `Operation ${operation.id} returned undeclared domain failure ${reasonCode}.`,
      retryable: false,
    };
  }
  return { kind: "domain_failure", code: reasonCode, details: {} };
}

function startAfterAvailability(
  operation: RegisteredOperation,
  operationCall: OperationRuntimeCall,
  availability: ReturnType<RegisteredOperation["canStart"]>,
): OperationStartResult {
  if (!availability.available) {
    return startFailure(operation, availability.reasonCode);
  }
  return {
    kind: "started",
    proposal: { effects: [] },
    nextState: operationCall.state,
  };
}

function moveStartAvailability(
  context: OperationRuntimeContext,
  argumentsValue: Readonly<JsonObject>,
) {
  const targetEntityId = ENTITY_TARGET_ARGUMENTS_SCHEMA.safeParse(argumentsValue)
    .data?.targetEntityId;
  const target = targetEntityId
    ? context.world.objects.get(targetEntityId)
    : undefined;
  const targetDefinition = target
    ? context.registry.getObject(target.definitionId)?.definition
    : undefined;
  if (!target || !targetDefinition) {
    return {
      available: false as const,
      reasonCode: "unknown_target",
      summary: "The movement target does not exist",
      details: { summary: "The movement target does not exist" },
    };
  }
  if (!targetDefinition.capabilities.includes("approachable")) {
    return {
      available: false as const,
      reasonCode: "movement_blocked",
      summary: "The movement target is not approachable",
      details: { summary: "The movement target is not approachable" },
    };
  }
  const operation = createMoveOperation();
  const route = operation.canStart(context, argumentsValue);
  return route;
}

function observeStartAvailability(
  context: OperationRuntimeContext,
  argumentsValue: Readonly<JsonObject>,
) {
  const targetEntityId = ENTITY_TARGET_ARGUMENTS_SCHEMA.safeParse(argumentsValue)
    .data?.targetEntityId;
  const target = targetEntityId
    ? context.world.objects.get(targetEntityId)
    : undefined;
  const targetDefinition = target
    ? context.registry.getObject(target.definitionId)?.definition
    : undefined;
  const agent = context.world.agents.get(context.agentId);
  if (
    !target ||
    !targetDefinition?.capabilities.includes("observable") ||
    !agent?.knowledge.visibleEntityIds.has(targetEntityId as never)
  ) {
    return {
      available: false as const,
      reasonCode: "target_not_visible",
      summary: `${targetEntityId ?? "Target"} is not currently visible`,
      details: { summary: `${targetEntityId ?? "Target"} is not currently visible` },
    };
  }
  return { available: true as const };
}

function waitStartAvailability(
  context: OperationRuntimeContext,
  argumentsValue: Readonly<JsonObject>,
) {
  const parsed = WaitOperationArgumentsSchema.safeParse(argumentsValue);
  const max =
    context.world.simulationRulesLock.rules.operations.wait.maxDurationTicks;
  if (!parsed.success || parsed.data.durationTicks > max) {
    return {
      available: false as const,
      reasonCode: "invalid_duration",
      summary: `Wait duration must not exceed ${max} ticks`,
      details: { summary: `Wait duration must not exceed ${max} ticks` },
    };
  }
  return { available: true as const };
}

function moveResult(stateValue: Readonly<JsonObject>): JsonObject {
  const state = HostedMoveOperationStateSchema.parse(stateValue);
  return MoveOperationResultSchema.parse({
    nearby: state.accumulatedObservations.slice(
      state.observationDeliveryCursor,
    ),
  });
}

function acknowledgeMoveResult(
  stateValue: Readonly<JsonObject>,
  resultValue: Readonly<JsonObject>,
): JsonObject {
  const state = HostedMoveOperationStateSchema.parse(stateValue);
  const expected = moveResult(state);
  const actual = MoveOperationResultSchema.parse(resultValue);
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error("Move fuse result does not match its pending observations");
  }
  return {
    ...state,
    observationDeliveryCursor: state.accumulatedObservations.length,
  };
}

function legacyCoreRuntime(
  operation: RegisteredOperation,
  options: {
    readonly displayName: string;
    readonly parametersSchema: z.ZodType<JsonObject>;
    readonly target: HostedOperationRuntime["target"];
    readonly duration: HostedOperationRuntime["duration"];
    readonly resultFromState?: (
      state: Readonly<JsonObject>,
    ) => JsonObject;
    readonly fuseFromState?: (
      state: Readonly<JsonObject>,
    ) => JsonObject | null;
    readonly acknowledgeFuseResult?: (
      state: Readonly<JsonObject>,
      result: Readonly<JsonObject>,
    ) => JsonObject;
    readonly start?: (
      context: OperationRuntimeContext,
      operation: OperationRuntimeCall,
    ) => OperationStartResult;
  },
): UnboundAgentOperationRuntime {
  const resultFromState =
    options.resultFromState ?? (() => EMPTY_RESULT_SCHEMA.parse({}));
  return {
    id: operation.id,
    displayName: options.displayName,
    trigger: "active_command",
    target: options.target,
    duration: options.duration,
    taskSlots: operation.taskSlots,
    eventIgnore: operation.eventIgnore,
    publicBehavior: operation.publicBehavior,
    domainFailures: hostedFailures(operation),
    arbitrationFailureMappings: operation.arbitrationFailureMappings,
    resultSchema: operation.resultSchema,
    stateSchema: operation.stateSchema,
    parametersSchema: options.parametersSchema,
    initialState: (context, _host, argumentsValue) =>
      operation.initialState(context, argumentsValue),
    resolveDuration: (context, _host, argumentsValue) =>
      operation.resolveDuration(context, argumentsValue),
    start:
      options.start ??
      ((_context, operationCall) => ({
        kind: "started",
        proposal: { effects: [] },
        nextState: operationCall.state,
      })),
    complete: (_context, operationCall) => ({
      effects: [],
      result: resultFromState(operationCall.state),
    }),
    fail: (_context, operationCall) => ({
      effects: [],
      result: resultFromState(operationCall.state),
    }),
    cancel: (_context, operationCall) => ({
      effects: [],
      result: resultFromState(operationCall.state),
    }),
    fuse: (_context, operationCall) =>
      options.fuseFromState?.(operationCall.state) ?? null,
    acknowledgeFuseResult: (_context, operationCall, result) =>
      options.acknowledgeFuseResult?.(operationCall.state, result) ??
      operationCall.state,
    mapArbitrationFailure: (_context, _operationCall, failure) =>
      mapOperationArbitrationFailure(
        operation.arbitrationFailureMappings,
        hostedFailures(operation),
        failure,
      ),
  };
}

export const ReadOperationArgumentsSchema = z
  .object({ hostDefinitionId: OperationHostDefinitionIdSchema })
  .strict();

const ReadManualResultSchema = z
  .object({
    kind: z.literal("manual"),
    hostDefinitionId: OperationHostDefinitionIdSchema,
    hostKind: z.enum(["agent", "furniture"]),
    hostDisplayName: z.string().min(1).max(160),
    operations: z.array(OperationManualSchema),
  })
  .strict();
const ReadUnavailableResultSchema = z
  .object({
    kind: z.literal("unavailable"),
    hostDefinitionId: OperationHostDefinitionIdSchema,
    summary: z.string().min(1).max(500),
  })
  .strict();
const ReadCancelledResultSchema = z
  .object({
    kind: z.literal("cancelled"),
    hostDefinitionId: OperationHostDefinitionIdSchema,
  })
  .strict();
export const ReadOperationResultSchema = z.discriminatedUnion("kind", [
  ReadManualResultSchema,
  ReadUnavailableResultSchema,
  ReadCancelledResultSchema,
]);
const ReadOperationStateSchema = z
  .object({ result: ReadManualResultSchema.nullable() })
  .strict();
const ReadFailureDetailsSchema = z
  .object({ hostDefinitionId: OperationHostDefinitionIdSchema })
  .strict();

function staticHostManual(
  context: OperationRuntimeContext,
  hostDefinitionId: string,
): z.infer<typeof ReadManualResultSchema> | null {
  const agent = context.registry.getAgent(hostDefinitionId)?.definition;
  const object = context.registry.getObject(hostDefinitionId)?.definition;
  if (agent && object) {
    throw new Error(`Ambiguous operation host definition: ${hostDefinitionId}`);
  }
  if (agent) {
    return ReadManualResultSchema.parse({
      kind: "manual",
      hostDefinitionId,
      hostKind: "agent",
      hostDisplayName: agent.displayName,
      operations: [...agentOperationMounts(agent)]
        .sort((left, right) =>
          compareStableIds(left.operationId, right.operationId),
        )
        .map((operation) => operation.manual),
    });
  }
  if (object) {
    return ReadManualResultSchema.parse({
      kind: "manual",
      hostDefinitionId,
      hostKind: "furniture",
      hostDisplayName: object.displayName,
      operations: [...object.interactions]
        .sort((left, right) =>
          compareStableIds(left.manual.operationId, right.manual.operationId),
        )
        .map((interaction) => interaction.manual),
    });
  }
  return null;
}

function createReadRuntime(): UnboundAgentOperationRuntime {
  return {
    id: OperationIdSchema.parse("core.read"),
    displayName: "Read",
    trigger: "active_command",
    target: { kind: "none" },
    duration: { kind: "fixed" },
    taskSlots: ["HEAD"],
    eventIgnore: [],
    publicBehavior: { kind: "hidden" },
    domainFailures: [
      {
        code: "unknown_host_definition",
        summary: "The requested host definition does not exist",
        detailsSchema: ReadFailureDetailsSchema,
        resultSchema: ReadUnavailableResultSchema,
      },
    ],
    arbitrationFailureMappings: {},
    resultSchema: ReadOperationResultSchema,
    stateSchema: ReadOperationStateSchema,
    parametersSchema: ReadOperationArgumentsSchema,
    initialState: () => ({ result: null }),
    resolveDuration: () => ({ kind: "fixed", totalTicks: ZERO_TICKS }),
    start: (context, operation) => {
      const { hostDefinitionId } = ReadOperationArgumentsSchema.parse(
        operation.arguments,
      );
      const result = staticHostManual(context, hostDefinitionId);
      if (!result) {
        return {
          kind: "domain_failure",
          code: "unknown_host_definition",
          details: { hostDefinitionId },
        };
      }
      return {
        kind: "started",
        proposal: { effects: [] },
        nextState: { result },
      };
    },
    tick: (_context, operation) => {
      const state = ReadOperationStateSchema.parse(operation.state);
      if (!state.result) {
        return {
          kind: "technical_failure",
          category: "protocol",
          code: "read_result_not_ready",
          message: "The local read result was not prepared during start.",
          retryable: false,
        };
      }
      return { kind: "complete", nextState: state };
    },
    complete: (_context, operation) => {
      const result = ReadOperationStateSchema.parse(operation.state).result;
      if (!result) throw new Error("Cannot complete read without a prepared result");
      return { effects: [], result };
    },
    fail: (_context, operation, failure) => {
      const { hostDefinitionId } = ReadFailureDetailsSchema.parse(
        failure.details,
      );
      ReadOperationArgumentsSchema.parse(operation.arguments);
      return {
        effects: [],
        result: {
          kind: "unavailable",
          hostDefinitionId,
          summary: "The requested host definition does not exist.",
        },
      };
    },
    cancel: (_context, operation) => ({
      effects: [],
      result: {
        kind: "cancelled",
        hostDefinitionId: ReadOperationArgumentsSchema.parse(
          operation.arguments,
        ).hostDefinitionId,
      },
    }),
    fuse: () => null,
    acknowledgeFuseResult: (_context, operation) => operation.state,
    mapArbitrationFailure: (_context, _operationCall, failure) =>
      mapOperationArbitrationFailure({}, [], failure),
  };
}

function createThinkRuntime(): UnboundAgentOperationRuntime {
  return {
    id: OperationIdSchema.parse("core.think"),
    displayName: "Think",
    trigger: "active_command",
    target: { kind: "none" },
    duration: { kind: "fixed" },
    taskSlots: ["HEAD"],
    eventIgnore: [],
    publicBehavior: { kind: "visible", label: "thinking" },
    domainFailures: [],
    arbitrationFailureMappings: {},
    resultSchema: EMPTY_RESULT_SCHEMA,
    stateSchema: EMPTY_OPERATION_STATE_SCHEMA,
    parametersSchema: ThinkOperationArgumentsSchema,
    initialState: () => ({}),
    resolveDuration: () => ({ kind: "fixed", totalTicks: ZERO_TICKS }),
    start: (_context, operation) => {
      ThinkOperationArgumentsSchema.parse(operation.arguments);
      EMPTY_OPERATION_STATE_SCHEMA.parse(operation.state);
      return {
        kind: "started",
        proposal: { effects: [] },
        nextState: {},
      };
    },
    complete: () => ({ effects: [], result: {} }),
    fail: () => ({ effects: [], result: {} }),
    cancel: () => ({ effects: [], result: {} }),
    fuse: () => null,
    acknowledgeFuseResult: (_context, operation) => operation.state,
    mapArbitrationFailure: (_context, _operation, failure) =>
      mapOperationArbitrationFailure({}, [], failure),
  };
}

const RecallOperationArgumentsSchema = z
  .object({ query: z.string().min(1) })
  .strict();
const SpeakOperationArgumentsSchema = z
  .object({
    content: z.string().min(1),
    volume: z.enum(["quiet", "normal", "loud"]),
  })
  .strict();

function unavailableRuntime(options: {
  readonly id: "core.recall" | "core.speak";
  readonly displayName: string;
  readonly parametersSchema: z.ZodType<JsonObject>;
  readonly publicBehavior: { readonly kind: "visible"; readonly label: string };
  readonly failureCode: string;
  readonly failureMessage: string;
}): UnboundAgentOperationRuntime {
  return {
    id: OperationIdSchema.parse(options.id),
    displayName: options.displayName,
    trigger: "active_command",
    target: { kind: "none" },
    duration: { kind: "indeterminate" },
    taskSlots: ["HEAD"],
    eventIgnore: [],
    publicBehavior: options.publicBehavior,
    domainFailures: [],
    arbitrationFailureMappings: {},
    resultSchema: EMPTY_RESULT_SCHEMA,
    stateSchema: EMPTY_OPERATION_STATE_SCHEMA,
    parametersSchema: options.parametersSchema,
    initialState: () => ({}),
    resolveDuration: () => ({ kind: "indeterminate" }),
    start: () => ({
      kind: "technical_failure",
      category: "configuration",
      code: options.failureCode,
      message: options.failureMessage,
      retryable: false,
    }),
    complete: () => {
      throw new Error(options.failureMessage);
    },
    fail: () => {
      throw new Error(options.failureMessage);
    },
    cancel: () => ({ effects: [], result: {} }),
    fuse: () => null,
    acknowledgeFuseResult: (_context, operation) => operation.state,
    mapArbitrationFailure: (_context, _operationCall, failure) =>
      mapOperationArbitrationFailure({}, [], failure),
  };
}

function coreAgentOperationImplementations(): ReadonlyMap<
  OperationId,
  UnboundAgentOperationRuntime
> {
  const move = createMoveOperation();
  const observe = createObserveOperation();
  const wait = createWaitOperation();
  const implementations: readonly UnboundAgentOperationRuntime[] = [
    {
      ...legacyCoreRuntime(move, {
      displayName: "Move",
      parametersSchema: ENTITY_TARGET_ARGUMENTS_SCHEMA,
      target: { kind: "object", requiredCapabilities: ["approachable"] },
      duration: { kind: "indeterminate" },
      resultFromState: moveResult,
      fuseFromState: moveResult,
      acknowledgeFuseResult: acknowledgeMoveResult,
      start: (context, operationCall) => {
        const available = startAfterAvailability(
          move,
          operationCall,
          moveStartAvailability(context, operationCall.arguments),
        );
        if (available.kind !== "started") return available;
        const firstStep = tickHostedMove(context, operationCall);
        if (firstStep.kind === "running") return { ...firstStep, kind: "started" };
        if (firstStep.kind === "complete") return {
          kind: "started", proposal: { effects: [] }, nextState: firstStep.nextState,
        };
        return firstStep;
      },
      }),
      stateSchema: HostedMoveOperationStateSchema,
      resultSchema: HostedMoveOperationResultSchema,
      domainFailures: hostedFailures(move).map((failure) => ({ ...failure, resultSchema: HostedMoveOperationResultSchema })),
      fail: (context, operation, failure) => ({
        ...hostedMoveCleanupEffects(context, operation), result: { ...moveResult(operation.state), failure },
      }),
      cancel: (context, operation) => ({
        ...hostedMoveCleanupEffects(context, operation), result: moveResult(operation.state),
      }),
      initialState: initialHostedMoveState,
      tick: tickHostedMove,
      accumulateObservations: accumulateHostedMoveObservations,
    },
    legacyCoreRuntime(observe, {
      displayName: "Observe",
      parametersSchema: ENTITY_TARGET_ARGUMENTS_SCHEMA,
      target: { kind: "object", requiredCapabilities: ["observable"] },
      duration: { kind: "fixed" },
      start: (context, operationCall) =>
        startAfterAvailability(
          observe,
          operationCall,
          observeStartAvailability(context, operationCall.arguments),
        ),
    }),
    createReadRuntime(),
    createThinkRuntime(),
    unavailableRuntime({
      id: "core.recall",
      displayName: "Recall",
      parametersSchema: RecallOperationArgumentsSchema,
      publicBehavior: { kind: "visible", label: "thinking" },
      failureCode: "recall_runtime_unavailable",
      failureMessage:
        "Recall is unavailable until the L5 archive-memory runtime is connected.",
    }),
    unavailableRuntime({
      id: "core.speak",
      displayName: "Speak",
      parametersSchema: SpeakOperationArgumentsSchema,
      publicBehavior: { kind: "visible", label: "speaking" },
      failureCode: "speak_runtime_unavailable",
      failureMessage:
        "Speak is unavailable until the sound execution runtime is connected.",
    }),
    legacyCoreRuntime(wait, {
      displayName: "Wait",
      parametersSchema: WaitOperationArgumentsSchema,
      target: { kind: "none" },
      duration: { kind: "fixed" },
      start: (context, operationCall) =>
        startAfterAvailability(
          wait,
          operationCall,
          waitStartAvailability(context, operationCall.arguments),
        ),
    }),
  ];
  return new Map(
    implementations.map((implementation) => [
      implementation.id,
      implementation,
    ]),
  );
}

/** 核心可由角色定义挂载的 operation ID；实际可调用性仍由宿主 registry 决定。 */
export function knownCoreAgentOperationIds(): readonly OperationId[] {
  return [...coreAgentOperationImplementations().keys()];
}

export function bindAgentOperationRuntime(
  definition: AgentDefinition,
  mount: AgentOperationDefinition,
): HostedOperationRuntime {
  const implementation = coreAgentOperationImplementations().get(
    mount.operationId,
  );
  if (!implementation) {
    throw new Error(
      `Agent ${definition.id} mounts unknown core operation ${mount.operationId}`,
    );
  }
  const assertHostBinding = (
    context: OperationRuntimeContext,
    host: OperationHostReference,
  ): void => {
    if (host.kind !== "agent" || host.hostEntityId !== context.agentId) {
      throw new Error(
        `Agent operation ${mount.operationId} must be hosted by its acting character`,
      );
    }
    const agent = context.world.agents.get(context.agentId);
    if (agent?.definitionId !== definition.id) {
      throw new Error(
        `Agent operation ${mount.operationId} is mounted on ${definition.id}, not ${agent?.definitionId ?? "an unknown definition"}`,
      );
    }
  };
  const assertCallBinding = (
    context: OperationRuntimeContext,
    operation: Parameters<HostedOperationRuntime["start"]>[1],
  ): void => {
    assertHostBinding(context, operation.host);
    assertCallMetadataBinding(operation);
  };
  const assertCallMetadataBinding = (
    operation: Parameters<HostedOperationRuntime["start"]>[1],
  ): void => {
    if (
      operation.operationId !== implementation.id ||
      operation.host.kind !== "agent" ||
      operation.hostDefinition.kind !== "agent" ||
      operation.hostDefinition.hostDefinitionId !== definition.id
    ) {
      throw new Error(
        `Agent operation call is not bound to ${definition.id}:${implementation.id}`,
      );
    }
  };

  const runtime: HostedOperationRuntime = {
    ...implementation,
    ownerPluginId: null,
    host: { kind: "agent", hostDefinitionId: definition.id },
    manual: mount.manual,
    initialState: (context, host, argumentsValue) => {
      assertHostBinding(context, host);
      return implementation.initialState(context, host, argumentsValue);
    },
    resolveDuration: (context, host, argumentsValue) => {
      assertHostBinding(context, host);
      return implementation.resolveDuration(context, host, argumentsValue);
    },
    start: (context, operation) => {
      assertCallBinding(context, operation);
      return implementation.start(context, operation);
    },
    ...(implementation.tick
      ? {
          tick: (context, operation) => {
            assertCallBinding(context, operation);
            return implementation.tick!(context, operation);
          },
        }
      : {}),
    complete: (context, operation) => {
      assertCallBinding(context, operation);
      return implementation.complete(context, operation);
    },
    fail: (context, operation, failure) => {
      assertCallBinding(context, operation);
      return implementation.fail(context, operation, failure);
    },
    cancel: (context, operation) => {
      assertCallBinding(context, operation);
      return implementation.cancel(context, operation);
    },
    fuse: (context, operation) => {
      assertCallBinding(context, operation);
      return implementation.fuse(context, operation);
    },
    acknowledgeFuseResult: (context, operation, result) => {
      assertCallBinding(context, operation);
      return implementation.acknowledgeFuseResult(context, operation, result);
    },
    mapArbitrationFailure: (context, operation, failure) => {
      try {
        assertCallBinding(context, operation);
      } catch (error) {
        return invalidOperationCallBinding(
          error instanceof Error ? error.message : String(error),
        );
      }
      return implementation.mapArbitrationFailure(context, operation, failure);
    },
  };
  assertHostedOperationContract(
    `Agent ${definition.id} operation ${mount.operationId}`,
    runtime,
  );
  return Object.freeze(runtime);
}

export function legacyCoreAgentOperations(): readonly RegisteredOperation[] {
  return [createWaitOperation(), createObserveOperation(), createMoveOperation()];
}

export function mountedAgentOperationRuntimes(
  definitions: Iterable<AgentDefinition>,
): readonly HostedOperationRuntime[] {
  return [...definitions]
    .sort((left, right) => compareStableIds(left.id, right.id))
    .flatMap((definition) =>
      [...agentOperationMounts(definition)]
        .sort((left, right) =>
          compareStableIds(left.operationId, right.operationId),
        )
        .map((mount) => bindAgentOperationRuntime(definition, mount)),
    );
}
