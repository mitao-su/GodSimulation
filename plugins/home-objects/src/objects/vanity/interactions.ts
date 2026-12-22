import { z } from "zod";

import {
  operationParametersJsonSchema,
  type InteractionContext,
  type InteractionDefinition,
} from "@god-sim/plugin-sdk";
import {
  AgentIdSchema,
  AppearanceAfterSchema,
  EntityIdSchema,
  type JsonObject,
} from "@god-sim/protocol";

import type { VanityState } from "./state";

/** 化妆的调用参数同样要求模型给出完整六字段 appearanceAfter，完成时不再发起隐藏模型调用。 */
export interface MakeupArguments extends JsonObject {
  readonly targetEntityId: string;
  readonly appearanceAfter: JsonObject;
}

// protocol 的 JsonObject 不允许可选属性取 undefined，故参数类型只声明为 JsonObject；
// 运行时仍由 AppearanceAfterSchema 严格解析完整六字段。
export const makeupArgumentsSchema: z.ZodType<MakeupArguments> = z
  .object({
    targetEntityId: EntityIdSchema,
    appearanceAfter: AppearanceAfterSchema,
  })
  .strict() as unknown as z.ZodType<MakeupArguments>;

const emptyResultSchema = z.object({}).strict();
const failureDetailsSchema = z.object({ summary: z.string() }).strict();
const occupiedFailureDetailsSchema = z
  .object({
    resourceEntityId: EntityIdSchema,
    winnerAgentId: AgentIdSchema,
  })
  .strict();

function releaseIfHeld(state: Readonly<VanityState>, context: InteractionContext) {
  if (state.occupiedBy !== context.actor.agentId) return { effects: [] };
  return {
    effects: [
      {
        type: "release_occupancy" as const,
        entityId: context.object.entityId,
        agentId: context.actor.agentId,
        expectedObjectVersion: context.object.version,
      },
    ],
  };
}

/** 化妆只挂在梳妆台家具宿主上；距离、占用与可用性在调用建立后的首个执行步骤校验。 */
export const applyMakeupInteraction: InteractionDefinition<VanityState, MakeupArguments> = {
  id: "apply_makeup",
  displayName: "Apply makeup at the vanity",
  trigger: "active_command",
  manual: {
    operationId: "object.home.vanity.apply_makeup" as never,
    displayName: "Apply makeup at the vanity",
    summary:
      "Use this vanity to change your appearance. Provide the complete appearance description expected after the operation.",
    taskSlots: ["BODY"],
    parametersSchema: operationParametersJsonSchema(makeupArgumentsSchema),
    target: { kind: "object", requiredCapabilities: ["approachable"] },
    duration: { kind: "indeterminate" },
    worldPreconditions: [
      {
        failureCode: "out_of_range",
        description: "The character must be at the vanity interaction position.",
      },
      {
        failureCode: "occupied",
        description: "Another character may already be using the vanity.",
      },
    ],
  },
  target: { kind: "object", requiredCapabilities: ["approachable"] },
  duration: { kind: "indeterminate" },
  taskSlots: ["BODY"],
  parametersSchema: makeupArgumentsSchema,
  resolveDuration: () => ({ kind: "indeterminate" }),
  eventIgnore: [],
  publicBehavior: {
    kind: "visible",
    label: "applying makeup at the vanity",
    renderStatus: "interact_object",
  },
  arbitrationFailureMappings: {
    resource_claimed: {
      failureCode: "occupied",
      buildDetails: ({ resourceEntityId, winnerAgentId }) => ({
        resourceEntityId,
        winnerAgentId,
      }),
    },
  },
  domainFailures: [
    {
      code: "out_of_range",
      summary: "The vanity is out of range",
      detailsSchema: failureDetailsSchema,
      resultSchema: emptyResultSchema,
    },
    {
      code: "occupied",
      summary: "The vanity is occupied",
      detailsSchema: occupiedFailureDetailsSchema,
      resultSchema: emptyResultSchema,
    },
  ],
  resultSchema: emptyResultSchema,
  canStart(state, context) {
    if (state.occupiedBy === null || state.occupiedBy === context.actor.agentId) {
      return { available: true };
    }
    return {
      available: false,
      reasonCode: "occupied",
      summary: `The vanity is being used by ${state.occupiedBy}`,
      details: {
        resourceEntityId: context.object.entityId,
        winnerAgentId: AgentIdSchema.parse(state.occupiedBy),
      },
    };
  },
  start(state, context) {
    if (state.occupiedBy !== null && state.occupiedBy !== context.actor.agentId) {
      return { effects: [] };
    }
    return {
      effects: [
        {
          type: "reserve_occupancy",
          entityId: context.object.entityId,
          agentId: context.actor.agentId,
          expectedObjectVersion: context.object.version,
        },
      ],
    };
  },
  complete(_state, context) {
    return {
      effects: [
        {
          type: "release_occupancy",
          entityId: context.object.entityId,
          agentId: context.actor.agentId,
          expectedObjectVersion: context.object.version,
        },
      ],
    };
  },
  fail: releaseIfHeld,
  cancel: releaseIfHeld,
  fuse: () => null,
};
