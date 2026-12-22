import { z } from "zod";
import { describe, expect, it } from "vitest";

import {
  AgentIdSchema,
  EntityIdSchema,
  OperationManualSchema,
  type JsonObject,
  OperationArbitrationFailureSchema,
  type OperationTargetRequirement,
} from "@god-sim/protocol";

import {
  assertHostedOperationContract,
  mapOperationArbitrationFailure,
  PublicBehaviorDeclarationSchema,
  OperationStartResultSchema,
  OperationTerminalProposalSchema,
  OperationTickResultSchema,
  operationParametersJsonSchema,
  validateOperationDomainFailureOutcome,
  validateOperationStateTransition,
  type HostedOperationDefinition,
} from "./operation-contract";
import { bindHostedInteractionDefinition } from "../object/object-interaction";
import type { AgentDefinition } from "../agent/agent-definition";
import { AgentOperationDefinitionSchema } from "../agent/agent-operation";
import { ObjectCapabilitiesSchema } from "../object/object-definition";

const parametersSchema = z
  .object({ hostDefinitionId: z.string().min(1) })
  .strict();
const operationStateSchema = z.object({ delivered: z.boolean() }).strict();
const failureDetailsSchema = z.object({ hostDefinitionId: z.string() }).strict();
const failureResultSchema = z.object({ reason: z.string() }).strict();
const arbitrationFailureDetailsSchema = z
  .object({
    resourceEntityId: EntityIdSchema,
    winnerAgentId: AgentIdSchema,
  })
  .strict();

const manual = OperationManualSchema.parse({
  operationId: "core.read",
  displayName: "Read manual",
  summary: "Read the static manual for one host definition.",
  taskSlots: ["HEAD"],
  parametersSchema: operationParametersJsonSchema(parametersSchema),
  target: { kind: "none" },
  duration: { kind: "fixed" },
  worldPreconditions: [
    {
      failureCode: "unknown_definition",
      description: "The requested host definition must exist.",
    },
  ],
});

type HostState = Record<string, never>;
type Context = { readonly worldTick: number };
type Arguments = z.infer<typeof parametersSchema>;
type OperationState = z.infer<typeof operationStateSchema>;

const hostedDefinition: HostedOperationDefinition<
  HostState,
  Context,
  Arguments,
  OperationState
> = {
  id: manual.operationId,
  displayName: manual.displayName,
  trigger: "active_command",
  manual,
  target: manual.target,
  duration: manual.duration,
  taskSlots: manual.taskSlots,
  parametersSchema,
  eventIgnore: [],
  publicBehavior: { kind: "hidden" },
  arbitrationFailureMappings: {},
  domainFailures: [
    {
      code: "unknown_definition",
      summary: "The requested host definition does not exist.",
      detailsSchema: failureDetailsSchema,
      resultSchema: failureResultSchema,
    },
  ],
  resultSchema: z.object({ manual: z.string() }).strict(),
  stateSchema: operationStateSchema,
  initialState: () => ({ delivered: false }),
  resolveDuration: () => ({ kind: "indeterminate" }),
  start: (_host, _context, _arguments, state) => ({
    kind: "started",
    proposal: { effects: [] },
    nextState: { ...state },
  }),
  tick: (_host, _context, _arguments, state) => ({
    kind: "complete",
    nextState: { ...state },
  }),
  complete: () => ({ effects: [], result: { manual: "contents" } }),
  fail: () => ({ effects: [], result: { reason: "Unknown definition" } }),
  cancel: () => ({ effects: [], result: {} }),
  fuse: (_host, _context, _arguments, state) =>
    state.delivered ? null : { manual: "contents" },
  acknowledgeFuseResult: (_host, _context, _arguments, state) => ({
    ...state,
    delivered: true,
  }),
};

function hostedDefinitionWithTarget(
  target: OperationTargetRequirement,
  targetParametersSchema: z.ZodType,
) {
  return {
    ...hostedDefinition,
    target,
    parametersSchema: targetParametersSchema,
    manual: OperationManualSchema.parse({
      ...manual,
      target,
      parametersSchema: operationParametersJsonSchema(targetParametersSchema),
    }),
  };
}

function hostedDefinitionWithArbitrationMapping(
  worldPreconditions: readonly {
    readonly failureCode: string;
    readonly description: string;
  }[],
  domainFailures: HostedOperationDefinition<
    HostState,
    Context,
    Arguments,
    OperationState
  >["domainFailures"],
) {
  return {
    ...hostedDefinition,
    manual: OperationManualSchema.parse({
      ...manual,
      worldPreconditions,
    }),
    domainFailures,
    arbitrationFailureMappings: {
      resource_claimed: {
        failureCode: "occupied",
        buildDetails: ({ resourceEntityId, winnerAgentId }) => ({
          resourceEntityId,
          winnerAgentId,
        }),
      },
    },
  } satisfies HostedOperationDefinition<
    HostState,
    Context,
    Arguments,
    OperationState
  >;
}

const resourceClaimedFailure = OperationArbitrationFailureSchema.parse({
  reasonCode: "resource_claimed",
  resourceEntityId: "fridge-1",
  winnerAgentId: "bob",
});

const arbitrationDomainFailures = [
  {
    code: "unrelated_failure",
    summary: "An unrelated failure.",
    detailsSchema: z.object({}).strict(),
    resultSchema: failureResultSchema,
  },
  {
    code: "occupied",
    summary: "The resource is occupied.",
    detailsSchema: arbitrationFailureDetailsSchema,
    resultSchema: failureResultSchema,
  },
] as const;

describe("hosted operation SDK contract", () => {
  it("keeps an agent mount separate from its core runtime", () => {
    const mount = AgentOperationDefinitionSchema.parse({
      operationId: "core.read",
      manual,
    });
    expect(mount).toEqual({ operationId: "core.read", manual });
    expect(
      AgentOperationDefinitionSchema.safeParse({
        operationId: "core.observe",
        manual,
      }).success,
    ).toBe(false);

    const agent: AgentDefinition = {
      id: "starter.test-agent",
      version: "1.0.0",
      displayName: "Test agent",
      persona: {
        background: "Test",
        personality: "Test",
        values: [],
        language: "English",
        thinkingStyle: "Test",
      },
      initialMemories: [],
      resourceId: "starter.test-agent",
      animationSetId: "starter.humanoid",
      operations: [mount],
    };
    expect(agent.operations?.[0]).toEqual(mount);
    expect("start" in mount).toBe(false);
  });

  it("requires next state from start and tick transitions", () => {
    expect(
      OperationStartResultSchema.parse({
        kind: "started",
        proposal: { effects: [] },
        nextState: { delivered: false },
      }),
    ).toEqual({
      kind: "started",
      proposal: { effects: [] },
      nextState: { delivered: false },
    });
    expect(
      OperationStartResultSchema.safeParse({
        kind: "started",
        proposal: { effects: [] },
      }).success,
    ).toBe(false);
    expect(
      OperationTickResultSchema.parse({
        kind: "complete",
        nextState: { delivered: true },
      }),
    ).toEqual({ kind: "complete", nextState: { delivered: true } });
  });

  it("validates every persisted state transition through stateSchema", () => {
    expect(
      validateOperationStateTransition(operationStateSchema, {
        delivered: true,
      }),
    ).toEqual({ kind: "valid_state", state: { delivered: true } });
    expect(
      validateOperationStateTransition(operationStateSchema, {
        delivered: "yes",
      }),
    ).toMatchObject({
      kind: "technical_failure",
      code: "invalid_operation_state",
    });
    expect(validateOperationStateTransition(z.any(), "not-an-object")).toMatchObject(
      {
        kind: "technical_failure",
        code: "invalid_operation_state",
      },
    );
  });

  it("keeps lifecycle result data separate from proposed effects", () => {
    expect(
      OperationTerminalProposalSchema.parse({
        effects: [],
        result: { status: "completed" },
      }),
    ).toEqual({ effects: [], result: { status: "completed" } });
    expect(
      OperationTerminalProposalSchema.safeParse({ effects: [] }).success,
    ).toBe(false);
  });

  it("accepts a complete hosted definition with one loading validator", () => {
    expect(() =>
      assertHostedOperationContract("Core read", hostedDefinition),
    ).not.toThrow();
  });

  it("maps arbitration reasons to explicit failures independently of manual order", () => {
    const firstOrder = hostedDefinitionWithArbitrationMapping(
      [
        {
          failureCode: "unrelated_failure",
          description: "An unrelated failure.",
        },
        {
          failureCode: "occupied",
          description: "The resource may already be occupied.",
        },
      ],
      arbitrationDomainFailures,
    );
    const secondOrder = hostedDefinitionWithArbitrationMapping(
      [
        {
          failureCode: "occupied",
          description: "The resource may already be occupied.",
        },
        {
          failureCode: "unrelated_failure",
          description: "An unrelated failure.",
        },
      ],
      arbitrationDomainFailures,
    );

    expect(() =>
      assertHostedOperationContract("First order", firstOrder),
    ).not.toThrow();
    expect(() =>
      assertHostedOperationContract("Second order", secondOrder),
    ).not.toThrow();

    const expected = {
      kind: "mapped",
      failure: {
        kind: "domain_failure",
        code: "occupied",
        details: {
          resourceEntityId: "fridge-1",
          winnerAgentId: "bob",
        },
      },
    } as const;
    expect(
      mapOperationArbitrationFailure(
        firstOrder.arbitrationFailureMappings,
        firstOrder.domainFailures,
        resourceClaimedFailure,
      ),
    ).toEqual(expected);
    expect(
      mapOperationArbitrationFailure(
        secondOrder.arbitrationFailureMappings,
        secondOrder.domainFailures,
        resourceClaimedFailure,
      ),
    ).toEqual(expected);
  });

  it("rejects an arbitration mapping that names an undeclared domain failure", () => {
    const definition = {
      ...hostedDefinitionWithArbitrationMapping(
        [
          {
            failureCode: "unrelated_failure",
            description: "An unrelated failure.",
          },
        ],
        [
          {
            code: "unrelated_failure",
            summary: "An unrelated failure.",
            detailsSchema: z.object({}).strict(),
            resultSchema: failureResultSchema,
          },
        ],
      ),
      arbitrationFailureMappings: {
        resource_claimed: {
          failureCode: "occupied",
          buildDetails: () => ({}),
        },
      },
    } as const;

    expect(() =>
      assertHostedOperationContract("Undeclared arbitration failure", definition),
    ).toThrow(/references undeclared failure occupied/i);
  });

  it("rejects an arbitration mapping with an unknown reason code", () => {
    const definition = {
      ...hostedDefinition,
      arbitrationFailureMappings: {
        made_up_reason: {
          failureCode: "unknown_definition",
          buildDetails: () => ({ hostDefinitionId: "home.unknown" }),
        },
      },
    } as const;

    expect(() =>
      assertHostedOperationContract("Unknown arbitration reason", definition),
    ).toThrow(/unknown arbitration failure reason made_up_reason/i);
  });

  it("rejects an arbitration mapping that is absent from manual preconditions", () => {
    const definition = hostedDefinitionWithArbitrationMapping(
      [
        {
          failureCode: "unrelated_failure",
          description: "An unrelated failure.",
        },
      ],
      arbitrationDomainFailures,
    );

    expect(() =>
      assertHostedOperationContract("Missing manual arbitration failure", definition),
    ).toThrow(/missing from manual world preconditions: occupied/i);
  });

  it("rejects an arbitration mapping without a details builder", () => {
    const definition = {
      ...hostedDefinitionWithArbitrationMapping(
        [
          {
            failureCode: "unknown_definition",
            description: "The requested host definition must exist.",
          },
        ],
        hostedDefinition.domainFailures,
      ),
      arbitrationFailureMappings: {
        resource_claimed: {
          failureCode: "unknown_definition",
        },
      },
    } as const;

    expect(() =>
      assertHostedOperationContract("Missing arbitration details builder", definition),
    ).toThrow(/requires a details builder/i);
  });

  it("rejects an arbitration mapping with a non-function details builder", () => {
    const definition = {
      ...hostedDefinitionWithArbitrationMapping(
        [
          {
            failureCode: "unknown_definition",
            description: "The requested host definition must exist.",
          },
        ],
        hostedDefinition.domainFailures,
      ),
      arbitrationFailureMappings: {
        resource_claimed: {
          failureCode: "unknown_definition",
          buildDetails: "not-a-function",
        },
      },
    } as const;

    expect(() =>
      assertHostedOperationContract("Invalid arbitration details builder", definition),
    ).toThrow(/requires a details builder/i);
  });

  it("returns an explicit unmapped result for an empty mapping table", () => {
    expect(
      mapOperationArbitrationFailure(
        {},
        arbitrationDomainFailures,
        resourceClaimedFailure,
      ),
    ).toEqual({ kind: "unmapped", reasonCode: "resource_claimed" });
  });

  it("turns an exception from the details schema into a technical failure", () => {
    const throwingDetailsSchema = {
      safeParse: () => {
        throw new Error("boom");
      },
    } as unknown as z.ZodType<JsonObject>;

    expect(
      mapOperationArbitrationFailure(
        {
          resource_claimed: {
            failureCode: "occupied",
            buildDetails: ({ resourceEntityId, winnerAgentId }) => ({
              resourceEntityId,
              winnerAgentId,
            }),
          },
        },
        [
          {
            code: "occupied",
            summary: "The resource is occupied.",
            detailsSchema: throwingDetailsSchema,
            resultSchema: failureResultSchema,
          },
        ],
        resourceClaimedFailure,
      ),
    ).toMatchObject({
      kind: "technical_failure",
      code: "arbitration_failure_details_validation_failed",
    });
  });

  it("rejects every required hosted definition field when missing", () => {
    const requiredFields = [
      "id",
      "displayName",
      "trigger",
      "manual",
      "target",
      "duration",
      "taskSlots",
      "parametersSchema",
      "eventIgnore",
      "publicBehavior",
      "arbitrationFailureMappings",
      "domainFailures",
      "resultSchema",
      "stateSchema",
      "initialState",
      "resolveDuration",
      "start",
      "complete",
      "fail",
      "cancel",
      "fuse",
      "acknowledgeFuseResult",
    ] as const;

    for (const field of requiredFields) {
      const candidate = { ...hostedDefinition } as Record<string, unknown>;
      delete candidate[field];
      expect(
        () => assertHostedOperationContract(`Missing ${field}`, candidate),
        field,
      ).toThrow();
    }
  });

  it("checks manual and runtime tracks, parameters, target, and duration", () => {
    const mismatches: readonly [string, Record<string, unknown>][] = [
      ["task slots", { taskSlots: ["BODY"] }],
      ["parameter schema", { parametersSchema: z.object({}).strict() }],
      ["target requirement", { target: { kind: "character" } }],
      ["duration declaration", { duration: { kind: "indeterminate" } }],
    ];
    for (const [message, mismatch] of mismatches) {
      expect(() =>
        assertHostedOperationContract("Mismatched read", {
          ...hostedDefinition,
          ...mismatch,
        }),
      ).toThrow(message);
    }
  });

  it("requires the canonical target ID parameter for external targets", () => {
    const characterParameters = z
      .object({ targetCharacterId: AgentIdSchema })
      .strict();
    const objectParameters = z
      .object({ targetEntityId: EntityIdSchema })
      .strict();

    expect(() =>
      assertHostedOperationContract(
        "Character target",
        hostedDefinitionWithTarget({ kind: "character" }, characterParameters),
      ),
    ).not.toThrow();
    expect(() =>
      assertHostedOperationContract(
        "Object target",
        hostedDefinitionWithTarget(
          { kind: "object", requiredCapabilities: ["container"] },
          objectParameters,
        ),
      ),
    ).not.toThrow();

    expect(() =>
      assertHostedOperationContract(
        "Unexpected character target",
        hostedDefinitionWithTarget(
          { kind: "none" },
          z.object({ targetCharacterId: AgentIdSchema }).strict(),
        ),
      ),
    ).toThrow("none target cannot declare parameter targetCharacterId");
    expect(() =>
      assertHostedOperationContract(
        "Unexpected object target",
        hostedDefinitionWithTarget(
          { kind: "none" },
          z.object({ targetEntityId: EntityIdSchema }).strict(),
        ),
      ),
    ).toThrow("none target cannot declare parameter targetEntityId");

    const emptyParameters = z.object({}).strict();
    expect(() =>
      assertHostedOperationContract(
        "Missing character target",
        hostedDefinitionWithTarget({ kind: "character" }, emptyParameters),
      ),
    ).toThrow("requires parameter targetCharacterId");
    expect(() =>
      assertHostedOperationContract(
        "Missing object target",
        hostedDefinitionWithTarget(
          { kind: "object", requiredCapabilities: ["container"] },
          emptyParameters,
        ),
      ),
    ).toThrow("requires parameter targetEntityId");

    expect(() =>
      assertHostedOperationContract(
        "Optional character target",
        hostedDefinitionWithTarget(
          { kind: "character" },
          z.object({ targetCharacterId: AgentIdSchema.optional() }).strict(),
        ),
      ),
    ).toThrow("requires parameter targetCharacterId");
    expect(() =>
      assertHostedOperationContract(
        "Noncanonical object target",
        hostedDefinitionWithTarget(
          { kind: "object", requiredCapabilities: ["container"] },
          z.object({ targetEntityId: z.string() }).strict(),
        ),
      ),
    ).toThrow("must use the canonical ID schema");
    expect(() =>
      assertHostedOperationContract(
        "Mismatched character target",
        hostedDefinitionWithTarget(
          { kind: "character" },
          z
            .object({
              targetCharacterId: AgentIdSchema,
              targetEntityId: EntityIdSchema.optional(),
            })
            .strict(),
        ),
      ),
    ).toThrow("character target cannot declare parameter targetEntityId");
    expect(() =>
      assertHostedOperationContract(
        "Mismatched object target",
        hostedDefinitionWithTarget(
          { kind: "object", requiredCapabilities: ["container"] },
          z
            .object({
              targetEntityId: EntityIdSchema,
              targetCharacterId: AgentIdSchema.optional(),
            })
            .strict(),
        ),
      ),
    ).toThrow("object target cannot declare parameter targetCharacterId");
    expect(() =>
      assertHostedOperationContract(
        "Object target without capabilities",
        hostedDefinitionWithTarget(
          { kind: "object", requiredCapabilities: [] },
          objectParameters,
        ),
      ),
    ).toThrow();
  });

  it("rejects parameter schemas that accept undeclared target IDs", () => {
    const strippingNoneParameters = z.object({});
    const passthroughNoneParameters = z.object({}).passthrough();
    const catchallNoneParameters = z.object({}).catchall(z.string());
    const passthroughCharacterParameters = z
      .object({ targetCharacterId: AgentIdSchema })
      .passthrough();
    const catchallObjectParameters = z
      .object({ targetEntityId: EntityIdSchema })
      .catchall(z.string());

    const permissiveDefinitions = [
      hostedDefinitionWithTarget({ kind: "none" }, strippingNoneParameters),
      hostedDefinitionWithTarget({ kind: "none" }, passthroughNoneParameters),
      hostedDefinitionWithTarget({ kind: "none" }, catchallNoneParameters),
      hostedDefinitionWithTarget(
        { kind: "character" },
        passthroughCharacterParameters,
      ),
      hostedDefinitionWithTarget(
        { kind: "object", requiredCapabilities: ["container"] },
        catchallObjectParameters,
      ),
    ];

    for (const definition of permissiveDefinitions) {
      expect(() =>
        assertHostedOperationContract("Permissive parameters", definition),
      ).toThrow("parameter schema must reject unknown properties");
    }
  });

  it("ties each domain failure code to details and visible result schemas", () => {
    expect(
      validateOperationDomainFailureOutcome(
        hostedDefinition.domainFailures,
        {
          kind: "domain_failure",
          code: "unknown_definition",
          details: { hostDefinitionId: "home.unknown" },
        },
        { reason: "Unknown definition" },
      ),
    ).toMatchObject({ kind: "valid_domain_failure" });
    expect(
      validateOperationDomainFailureOutcome(
        hostedDefinition.domainFailures,
        { kind: "domain_failure", code: "invented", details: {} },
        {},
      ),
    ).toMatchObject({
      kind: "technical_failure",
      code: "undeclared_domain_failure",
    });
    expect(
      validateOperationDomainFailureOutcome(
        hostedDefinition.domainFailures,
        {
          kind: "domain_failure",
          code: "unknown_definition",
          details: {},
        },
        { reason: "Unknown definition" },
      ),
    ).toMatchObject({
      kind: "technical_failure",
      code: "invalid_domain_failure_details",
    });
    expect(
      validateOperationDomainFailureOutcome(
        hostedDefinition.domainFailures,
        {
          kind: "domain_failure",
          code: "unknown_definition",
          details: { hostDefinitionId: "home.unknown" },
        },
        {},
      ),
    ).toMatchObject({
      kind: "technical_failure",
      code: "invalid_domain_failure_result",
    });
    expect(
      validateOperationDomainFailureOutcome(
        [
          {
            ...hostedDefinition.domainFailures[0]!,
            resultSchema: z.any(),
          },
        ],
        {
          kind: "domain_failure",
          code: "unknown_definition",
          details: { hostDefinitionId: "home.unknown" },
        },
        "not-an-object",
      ),
    ).toMatchObject({
      kind: "technical_failure",
      code: "invalid_domain_failure_result",
    });
  });

  it("advances fuse delivery state only through acknowledgement", () => {
    const initial = hostedDefinition.initialState(
      {},
      { worldTick: 0 },
      { hostDefinitionId: "home.refrigerator" },
    );
    const receipt = hostedDefinition.fuse(
      {},
      { worldTick: 0 },
      { hostDefinitionId: "home.refrigerator" },
      initial,
    );
    expect(receipt).toEqual({ manual: "contents" });
    expect(initial).toEqual({ delivered: false });
    const acknowledged = hostedDefinition.acknowledgeFuseResult(
      {},
      { worldTick: 0 },
      { hostDefinitionId: "home.refrigerator" },
      initial,
      receipt ?? {},
    );
    expect(acknowledged).toEqual({ delivered: true });
  });

  it("only accepts declared stable render statuses on visible public behavior", () => {
    expect(
      PublicBehaviorDeclarationSchema.parse({
        kind: "visible",
        label: "moving",
        renderStatus: "move",
      }),
    ).toEqual({ kind: "visible", label: "moving", renderStatus: "move" });
    expect(PublicBehaviorDeclarationSchema.parse({ kind: "visible", label: "waiting" })).toEqual({
      kind: "visible",
      label: "waiting",
    });
    expect(
      PublicBehaviorDeclarationSchema.safeParse({
        kind: "visible",
        label: "dancing",
        renderStatus: "dancing",
      }).success,
    ).toBe(false);
    expect(
      PublicBehaviorDeclarationSchema.safeParse({ kind: "hidden", renderStatus: "move" }).success,
    ).toBe(false);
  });

  it("validates the closed effect permission declaration on hosted contracts", () => {
    expect(() =>
      assertHostedOperationContract("Permitted read", {
        ...hostedDefinition,
        permissions: ["body_facts_write"],
      }),
    ).not.toThrow();
    expect(() =>
      assertHostedOperationContract("Unknown permission", {
        ...hostedDefinition,
        permissions: ["everything"],
      }),
    ).toThrow();
    expect(() =>
      assertHostedOperationContract("Non-array permission", {
        ...hostedDefinition,
        permissions: "body_facts_write",
      }),
    ).toThrow();
  });

  it("normalizes missing object interaction permissions to an empty declaration", () => {
    const interaction = {
      id: "use",
      displayName: "Use",
      trigger: "active_command",
      manual,
      target: manual.target,
      duration: manual.duration,
      taskSlots: manual.taskSlots,
      parametersSchema,
      eventIgnore: [],
      publicBehavior: { kind: "hidden" },
      domainFailures: [],
      arbitrationFailureMappings: {},
      resultSchema: z.object({}).strict(),
      resolveDuration: () => ({ kind: "indeterminate" }),
      complete: () => ({ effects: [] }),
      fail: () => ({ effects: [] }),
      cancel: () => ({ effects: [] }),
      fuse: () => null,
    } as never;
    expect(bindHostedInteractionDefinition(interaction).permissions).toEqual([]);
  });

  it("validates object capabilities independently from category tags", () => {
    expect(ObjectCapabilitiesSchema.parse(["heating", "container"])).toEqual([
      "heating",
      "container",
    ]);
    expect(
      ObjectCapabilitiesSchema.safeParse(["kitchen appliance"]).success,
    ).toBe(false);
  });
});
