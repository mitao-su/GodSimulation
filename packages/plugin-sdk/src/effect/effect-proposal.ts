import { z } from "zod";

import {
  AgentIdSchema,
  BodyFactsSchema,
  CoordinateSchema,
  EntityIdSchema,
  JsonValueSchema,
  OperationCallIdSchema,
  OperationDomainFailureCodeSchema,
} from "@god-sim/protocol";

/** 位移提议绑定当前调用进度与出发格，重复或过期提交不得再次移动。 */
export const MoveAgentEffectSchema = z.object({
  type: z.literal("move_agent"),
  agentId: AgentIdSchema,
  callId: OperationCallIdSchema,
  expectedProgressTicks: z.number().int().nonnegative(),
  from: CoordinateSchema,
  to: CoordinateSchema,
}).strict();
export type MoveAgentEffect = z.infer<typeof MoveAgentEffectSchema>;

/** 自动通行失败作为移动事实提交，来源事件与角色已知阻挡同时写入。 */
export const RecordTraversalBlockerEffectSchema = z.object({
  type: z.literal("record_traversal_blocker"),
  agentId: AgentIdSchema,
  callId: OperationCallIdSchema,
  expectedProgressTicks: z.number().int().nonnegative(),
  entityId: EntityIdSchema,
  expectedObjectVersion: z.number().int().nonnegative(),
  reasonCode: OperationDomainFailureCodeSchema,
  summary: z.string().min(1).max(500),
}).strict();
export type RecordTraversalBlockerEffect = z.infer<typeof RecordTraversalBlockerEffectSchema>;

export const ReplaceObjectStateEffectSchema = z
  .object({
    type: z.literal("replace_object_state"),
    entityId: EntityIdSchema,
    expectedObjectVersion: z.number().int().nonnegative(),
    state: JsonValueSchema,
  })
  .strict();

export const SetAgentNeedEffectSchema = z
  .object({
    type: z.literal("set_agent_need"),
    agentId: AgentIdSchema,
    need: z.literal("bladder"),
    value: z.number().int().min(0).max(100),
  })
  .strict();

export const ReserveOccupancyEffectSchema = z
  .object({
    type: z.literal("reserve_occupancy"),
    entityId: EntityIdSchema,
    agentId: AgentIdSchema,
    expectedObjectVersion: z.number().int().nonnegative(),
  })
  .strict();

export const ReleaseOccupancyEffectSchema = z
  .object({
    type: z.literal("release_occupancy"),
    entityId: EntityIdSchema,
    agentId: AgentIdSchema,
    expectedObjectVersion: z.number().int().nonnegative(),
  })
  .strict();

export const EmitPerceptibleResultEffectSchema = z
  .object({
    type: z.literal("emit_perceptible_result"),
    sourceEntityId: EntityIdSchema,
    audienceAgentIds: z.array(AgentIdSchema),
    senses: z.array(z.enum(["vision", "hearing", "contact", "interaction"])).min(1),
    summary: z.string().min(1).max(500),
  })
  .strict();

/** 效果可声明的写权限；未声明该权限的操作不得提交对应效果。 */
export const EffectPermissionSchema = z.enum(["body_facts_write"]);
export type EffectPermission = z.infer<typeof EffectPermissionSchema>;

/** 只有显式声明 body_facts_write 的效果才能修改权威身体事实，载荷是结构化变更。 */
export const SetBodyFactsEffectSchema = z
  .object({
    type: z.literal("set_body_facts"),
    agentId: AgentIdSchema,
    permission: z.literal("body_facts_write"),
    bodyFacts: BodyFactsSchema,
  })
  .strict();
export type SetBodyFactsEffect = z.infer<typeof SetBodyFactsEffectSchema>;

export const EffectSchema = z.discriminatedUnion("type", [
  MoveAgentEffectSchema,
  RecordTraversalBlockerEffectSchema,
  ReplaceObjectStateEffectSchema,
  SetAgentNeedEffectSchema,
  ReserveOccupancyEffectSchema,
  ReleaseOccupancyEffectSchema,
  EmitPerceptibleResultEffectSchema,
  SetBodyFactsEffectSchema,
]);

export type Effect = z.infer<typeof EffectSchema>;

export const EffectProposalSchema = z.object({ effects: z.array(EffectSchema) }).strict();
export type EffectProposal = z.infer<typeof EffectProposalSchema>;

/**
 * 接口先行的权限校验器：只有调用已声明的权限集合覆盖效果自带权限时，效果才可进入提交链路。
 * 不读取世界状态，也不替 committer 裁决；穿衣、脱衣、整理衣服与化妆均不声明该权限。
 */
export function assertEffectPermission(
  effect: Effect,
  declaredPermissions: readonly EffectPermission[],
): void {
  if (effect.type !== "set_body_facts") return;
  EffectPermissionSchema.parse(effect.permission);
  if (!declaredPermissions.includes(effect.permission)) {
    throw new Error(`Effect ${effect.type} requires declared permission ${effect.permission}`);
  }
}
