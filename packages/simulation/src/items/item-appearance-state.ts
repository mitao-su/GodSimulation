import {
  AgentBodyFactsSnapshotSchema,
  L2ItemAppearanceSnapshotFieldsSchema,
  PublicAppearanceProjectionSchema,
  compareStableIds,
  type AgentBodyFactsSnapshot,
  type AgentId,
  type ItemInstance,
  type L2ItemAppearanceSnapshotFields,
  type PublicAppearanceProjection,
} from "@god-sim/protocol";

import type { L2ItemAppearanceSnapshotSerializationPort } from "../engine/l2-snapshot-contract";

/**
 * W2-A P1 的物品/外观权威状态。容量占用按当前加载的定义声明现算，不写进物品实例，
 * 因此不进入 L2 快照片段，也不需要容量变更迁移。
 */
export interface ItemAppearanceRuntimeState {
  readonly items: readonly ItemInstance[];
  readonly agents: readonly AgentBodyFactsSnapshot[];
  readonly capacityUnitsByDefinition: ReadonlyMap<string, number>;
}

function definitionKey(definition: ItemInstance["definition"]): string {
  return `${definition.definitionId}@${definition.version}`;
}

/** 单件占用 × 数量的唯一计算口；容量键格式只在这里维护。 */
export function capacityUnitsFor(
  state: ItemAppearanceRuntimeState,
  item: ItemInstance,
): number {
  const units = state.capacityUnitsByDefinition.get(definitionKey(item.definition));
  if (units === undefined) {
    throw new Error(`Unknown item definition ${definitionKey(item.definition)}`);
  }
  if (!Number.isInteger(units) || units < 0) {
    throw new Error(`Invalid capacity units for ${definitionKey(item.definition)}`);
  }
  return units * item.quantity;
}

/** 只有 carried 计入随身容量；worn 不占容量，整组占用是单件占用 × 数量。 */
export function carriedCapacityUnits(
  state: ItemAppearanceRuntimeState,
  agentId: AgentId,
): number {
  return state.items
    .filter((item) => item.ownership.kind === "carried" && item.ownership.agentId === agentId)
    .reduce((total, item) => total + capacityUnitsFor(state, item), 0);
}

/** 实例 ID/角色快照不重复、归属角色已登记，且权威外观引用的穿着集合与物品归属一致。 */
export function assertItemAppearanceInvariants(
  state: ItemAppearanceRuntimeState,
  capacityLimit: number,
): void {
  if (!Number.isInteger(capacityLimit) || capacityLimit < 0) {
    throw new Error("Carry capacity limit must be a nonnegative integer");
  }
  const identifiers = state.items.map((item) => item.id);
  if (new Set(identifiers).size !== identifiers.length) {
    throw new Error("Duplicate item instance id");
  }
  const agentIds = state.agents.map((agent) => agent.agentId);
  if (new Set(agentIds).size !== agentIds.length) {
    throw new Error("Duplicate agent appearance snapshot");
  }
  for (const item of state.items) {
    if (!agentIds.includes(item.ownership.agentId)) {
      throw new Error(`Item ${item.id} belongs to an unknown agent ${item.ownership.agentId}`);
    }
  }
  for (const agent of state.agents) {
    AgentBodyFactsSnapshotSchema.parse(agent);
    const worn = state.items
      .filter(
        (item) =>
          item.ownership.kind === "worn" && item.ownership.agentId === agent.agentId,
      )
      .map((item) => item.id)
      .sort(compareStableIds);
    const declared = [...agent.appearance.wornItemIds].sort(compareStableIds);
    if (declared.length !== worn.length || declared.some((id, index) => id !== worn[index])) {
      throw new Error(`Appearance wornItemIds do not match ownership for ${agent.agentId}`);
    }
  }
  for (const agentId of new Set(state.agents.map((agent) => agent.agentId))) {
    if (carriedCapacityUnits(state, agentId) > capacityLimit) {
      throw new Error(`Carried capacity exceeds ${capacityLimit} for ${agentId}`);
    }
  }
}

/** 观察者只能读取对外可见分区，内部衣物与身体事实不出现在投影中。 */
export function toPublicAppearanceProjection(
  state: ItemAppearanceRuntimeState,
  agentId: AgentId,
): PublicAppearanceProjection {
  const agent = state.agents.find((candidate) => candidate.agentId === agentId);
  if (!agent) throw new Error(`Unknown agent ${agentId}`);
  return PublicAppearanceProjectionSchema.parse({
    externallyVisible: agent.appearance.description.externallyVisible,
  });
}

/** W2-IF 的字段片段端口：只序列化 items/agents，容量查表由当前定义声明恢复。 */
export function createItemAppearanceSerializationPort():
  L2ItemAppearanceSnapshotSerializationPort<ItemAppearanceRuntimeState> {
  return {
    serializeItemAppearance(runtime): L2ItemAppearanceSnapshotFields {
      return L2ItemAppearanceSnapshotFieldsSchema.parse({
        items: runtime.items,
        agents: runtime.agents,
      });
    },
    deserializeItemAppearance(fields, runtime): ItemAppearanceRuntimeState {
      const parsed = L2ItemAppearanceSnapshotFieldsSchema.parse(fields);
      return {
        ...runtime,
        items: parsed.items,
        agents: parsed.agents,
      };
    },
  };
}
