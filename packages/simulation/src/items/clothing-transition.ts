import { z } from "zod";

import {
  ClothingInstanceStateSchema,
  EntityIdSchema,
  ItemOwnershipSchema,
  type AgentId,
  type ClothingInstanceState,
  type EntityId,
  type ItemInstance,
} from "@god-sim/protocol";

import {
  assertItemAppearanceInvariants,
  carriedCapacityUnits,
  type ItemAppearanceRuntimeState,
} from "./item-appearance-state";

/** 封闭的游戏内失败码目录，供后续 wear/undress/adjust_clothing operation 声明使用。 */
export const ClothingTransitionFailureCodeSchema = z.enum([
  "unknown_item",
  "item_not_carried",
  "item_not_worn",
  "carry_capacity_full",
]);
export type ClothingTransitionFailureCode = z.infer<typeof ClothingTransitionFailureCodeSchema>;

export type ClothingTransitionResult =
  | { readonly kind: "applied"; readonly state: ItemAppearanceRuntimeState }
  | {
      readonly kind: "domain_failure";
      readonly code: ClothingTransitionFailureCode;
      readonly state: ItemAppearanceRuntimeState;
    };

function failed(
  state: ItemAppearanceRuntimeState,
  code: ClothingTransitionFailureCode,
): ClothingTransitionResult {
  return { kind: "domain_failure", code, state };
}

function definitionUnits(state: ItemAppearanceRuntimeState, item: ItemInstance): number {
  const key = `${item.definition.definitionId}@${item.definition.version}`;
  const units = state.capacityUnitsByDefinition.get(key);
  if (units === undefined || !Number.isInteger(units) || units < 0) {
    throw new Error(`Invalid capacity units for ${key}`);
  }
  return units * item.quantity;
}

function withOwnership(
  state: ItemAppearanceRuntimeState,
  itemId: EntityId,
  kind: "carried" | "worn",
): ItemAppearanceRuntimeState {
  const items = state.items.map((item) =>
    item.id === itemId
      ? { ...item, ownership: ItemOwnershipSchema.parse({ kind, agentId: item.ownership.agentId }) }
      : item,
  );
  return {
    ...state,
    items,
    agents: state.agents.map((agent) => ({
      ...agent,
      appearance: {
        ...agent.appearance,
        wornItemIds: items
          .filter(
            (item) =>
              item.ownership.kind === "worn" && item.ownership.agentId === agent.agentId,
          )
          .map((item) => item.id),
      },
    })),
  };
}

/** wear：carried → worn，释放对应容量；worn 不计入 9 单位随身携带容量。 */
export function wearItem(
  state: ItemAppearanceRuntimeState,
  itemId: EntityId,
  agentId: AgentId,
  capacityLimit: number,
): ClothingTransitionResult {
  const item = state.items.find((candidate) => candidate.id === itemId);
  if (!item) return failed(state, "unknown_item");
  if (item.ownership.kind !== "carried" || item.ownership.agentId !== agentId) {
    return failed(state, "item_not_carried");
  }
  const next = withOwnership(state, EntityIdSchema.parse(itemId), "worn");
  assertItemAppearanceInvariants(next, capacityLimit);
  return { kind: "applied", state: next };
}

/** undress：worn → carried 并重新占用容量；不足时按已声明 carry_capacity_full 失败且状态不变。 */
export function undressItem(
  state: ItemAppearanceRuntimeState,
  itemId: EntityId,
  agentId: AgentId,
  capacityLimit: number,
): ClothingTransitionResult {
  const item = state.items.find((candidate) => candidate.id === itemId);
  if (!item) return failed(state, "unknown_item");
  if (item.ownership.kind !== "worn" || item.ownership.agentId !== agentId) {
    return failed(state, "item_not_worn");
  }
  if (carriedCapacityUnits(state, agentId) + definitionUnits(state, item) > capacityLimit) {
    return failed(state, "carry_capacity_full");
  }
  const next = withOwnership(state, EntityIdSchema.parse(itemId), "carried");
  assertItemAppearanceInvariants(next, capacityLimit);
  return { kind: "applied", state: next };
}

/** adjust_clothing：只改衣服实例整理状态，定义 ID、实例 ID 与样式锚点一律不动。 */
export function adjustClothing(
  state: ItemAppearanceRuntimeState,
  itemId: EntityId,
  instanceStateValue: ClothingInstanceState,
): ClothingTransitionResult {
  const instanceState = ClothingInstanceStateSchema.parse(instanceStateValue);
  const item = state.items.find((candidate) => candidate.id === itemId);
  if (!item) return failed(state, "unknown_item");
  if (item.ownership.kind !== "worn") return failed(state, "item_not_worn");
  return {
    kind: "applied",
    state: {
      ...state,
      items: state.items.map((candidate) =>
        candidate.id === itemId ? { ...candidate, state: instanceState } : candidate,
      ),
    },
  };
}
