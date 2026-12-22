import {
  AppearanceAfterSchema,
  OperationCallIdSchema,
  type AgentBodyFactsSnapshot,
  type AgentId,
  type AppearanceAfter,
  type BodyFacts,
  type OperationCallId,
} from "@god-sim/protocol";

/**
 * 外观操作的待提交快照绑定 callId。调用开始与执行中的中间效果都不得改写权威外观；
 * 只有正常完成事务通过前置校验后才原子提交同一份快照。
 */
export interface AppearanceAfterRuntimeState {
  readonly agents: readonly AgentBodyFactsSnapshot[];
  readonly pending: ReadonlyMap<OperationCallId, AppearanceAfter>;
}

/** 通用结构化深比较：键集并集递归，不受键插入顺序影响，也不复制 Schema 字段清单。 */
function sameJsonValue(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false;
    return left.every((value, index) => sameJsonValue(value, right[index]));
  }
  if (typeof left !== "object" || left === null || typeof right !== "object" || right === null) {
    return false;
  }
  const keys = new Set([
    ...Object.keys(left as Record<string, unknown>),
    ...Object.keys(right as Record<string, unknown>),
  ]);
  for (const key of keys) {
    const leftValue = (left as Record<string, unknown>)[key];
    const rightValue = (right as Record<string, unknown>)[key];
    // 可选字段显式写 undefined 与字段缺失语义相同。
    if (leftValue === undefined && rightValue === undefined) continue;
    if (!sameJsonValue(leftValue, rightValue)) return false;
  }
  return true;
}

function sameBodyFacts(left: BodyFacts, right: BodyFacts): boolean {
  return sameJsonValue(left, right);
}

export interface CommitAppearanceAfterOptions {
  readonly agentId: AgentId;
  /** 完成时按权威状态重新校验前置条件、物品身份与归属；返回 false 视为校验失败。 */
  readonly validate: (after: AppearanceAfter) => boolean;
}

export function pendingAppearanceAfter(
  state: AppearanceAfterRuntimeState,
  callId: OperationCallId,
): AppearanceAfter | undefined {
  return state.pending.get(OperationCallIdSchema.parse(callId));
}

export function stageAppearanceAfter(
  state: AppearanceAfterRuntimeState,
  callId: OperationCallId,
  afterValue: AppearanceAfter,
): AppearanceAfterRuntimeState {
  const call = OperationCallIdSchema.parse(callId);
  const after = AppearanceAfterSchema.parse(afterValue);
  if (state.pending.has(call)) {
    throw new Error(`AppearanceAfter already staged for ${call}`);
  }
  const pending = new Map(state.pending);
  pending.set(call, after);
  return { ...state, pending };
}

/** 首步/运行中失败、取消或 replace 时丢弃待提交快照，权威外观保持不变。 */
export function discardAppearanceAfter(
  state: AppearanceAfterRuntimeState,
  callId: OperationCallId,
): AppearanceAfterRuntimeState {
  const call = OperationCallIdSchema.parse(callId);
  if (!state.pending.has(call)) return state;
  const pending = new Map(state.pending);
  pending.delete(call);
  return { ...state, pending };
}

/**
 * 原子提交：前置校验通过且 bodyFacts 与权威状态一致时，只替换外观分区并清除该调用的待提交快照。
 * 外观操作不得改写身体事实，任何失败都不产生状态变化。
 */
export function commitAppearanceAfter(
  state: AppearanceAfterRuntimeState,
  callId: OperationCallId,
  options: CommitAppearanceAfterOptions,
): AppearanceAfterRuntimeState {
  const call = OperationCallIdSchema.parse(callId);
  const after = state.pending.get(call);
  if (!after) throw new Error(`No staged AppearanceAfter for ${call}`);
  if (!options.validate(after)) {
    throw new Error(`AppearanceAfter validation failed for ${call}`);
  }
  const agent = state.agents.find((candidate) => candidate.agentId === options.agentId);
  if (!agent) throw new Error(`Unknown agent ${options.agentId}`);
  if (!sameBodyFacts(agent.bodyFacts, after.bodyFacts)) {
    throw new Error(`AppearanceAfter cannot rewrite bodyFacts for ${options.agentId}`);
  }
  const pending = new Map(state.pending);
  pending.delete(call);
  return {
    ...state,
    agents: state.agents.map((candidate) =>
      candidate.agentId === options.agentId
        ? { ...candidate, appearance: after.appearance }
        : candidate,
    ),
    pending,
  };
}
