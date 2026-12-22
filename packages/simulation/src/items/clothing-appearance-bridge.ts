import type {
  AgentBodyFactsSnapshot,
  AgentId,
  AppearanceAfter,
  EntityId,
  ItemInstance,
  OperationCallId,
} from "@god-sim/protocol";

import {
  commitAppearanceAfter,
  discardAppearanceAfter,
  pendingAppearanceAfter,
  stageAppearanceAfter,
  type AppearanceAfterRuntimeState,
} from "./appearance-after";
import {
  adjustClothing,
  undressItem,
  wearItem,
  type ClothingTransitionFailureCode,
  type ClothingTransitionResult,
} from "./clothing-transition";
import {
  assertItemAppearanceInvariants,
  type ItemAppearanceRuntimeState,
} from "./item-appearance-state";

/** 单一权威状态：物品归属与权威外观共用一份 agents/快照，不建立平行状态。 */
export interface ClothingAppearanceState {
  readonly items: readonly ItemInstance[];
  readonly agents: readonly AgentBodyFactsSnapshot[];
  readonly capacityUnitsByDefinition: ReadonlyMap<string, number>;
  readonly pending: ReadonlyMap<OperationCallId, AppearanceAfter>;
}

export type ClothingOperationKind = "wear" | "undress" | "adjust_clothing";

export type ClothingAppearanceOutcome =
  | { readonly kind: "completed"; readonly state: ClothingAppearanceState }
  | {
      readonly kind: "domain_failure";
      readonly code: ClothingTransitionFailureCode;
      readonly state: ClothingAppearanceState;
    };

export interface CompleteClothingAppearanceInput {
  readonly callId: OperationCallId;
  readonly agentId: AgentId;
  readonly operation: ClothingOperationKind;
  readonly itemId: EntityId;
  readonly capacityLimit: number;
  readonly arrangement?: string | undefined;
  readonly validate: (after: AppearanceAfter) => boolean;
}

function itemState(state: ClothingAppearanceState): ItemAppearanceRuntimeState {
  return {
    items: state.items,
    agents: state.agents,
    capacityUnitsByDefinition: state.capacityUnitsByDefinition,
  };
}

function pendingState(state: ClothingAppearanceState): AppearanceAfterRuntimeState {
  return { agents: state.agents, pending: state.pending };
}

function combine(
  items: ItemAppearanceRuntimeState,
  pending: AppearanceAfterRuntimeState,
): ClothingAppearanceState {
  return {
    items: items.items,
    agents: pending.agents,
    capacityUnitsByDefinition: items.capacityUnitsByDefinition,
    pending: pending.pending,
  };
}

/** 调用建立时暂存规范化后的 appearanceAfter，权威外观与物品归属都不变。 */
export function stageClothingAppearance(
  state: ClothingAppearanceState,
  callId: OperationCallId,
  appearanceAfter: AppearanceAfter,
): ClothingAppearanceState {
  return combine(itemState(state), stageAppearanceAfter(pendingState(state), callId, appearanceAfter));
}

/** 替换/取消/首步或运行中失败：丢弃待提交快照，权威状态保持；熔断 continue 不调用本函数即保留同一份快照。 */
export function discardClothingAppearance(
  state: ClothingAppearanceState,
  callId: OperationCallId,
): ClothingAppearanceState {
  return combine(itemState(state), discardAppearanceAfter(pendingState(state), callId));
}

/** 正常完成：先按权威状态执行归属/实例状态转移，再原子提交同一份 appearanceAfter。 */
export function completeClothingAppearance(
  state: ClothingAppearanceState,
  input: CompleteClothingAppearanceInput,
): ClothingAppearanceOutcome {
  if (!pendingAppearanceAfter(pendingState(state), input.callId)) {
    throw new Error(`No staged appearanceAfter for ${input.callId}`);
  }
  let transition: ClothingTransitionResult;
  switch (input.operation) {
    case "wear":
      transition = wearItem(itemState(state), input.itemId, input.agentId, input.capacityLimit);
      break;
    case "undress":
      transition = undressItem(itemState(state), input.itemId, input.agentId, input.capacityLimit);
      break;
    case "adjust_clothing":
      if (input.arrangement === undefined) {
        throw new Error("adjust_clothing requires an arrangement");
      }
      transition = adjustClothing(itemState(state), input.itemId, input.agentId, {
        schemaVersion: 1,
        arrangement: input.arrangement,
      });
      break;
  }
  if (transition.kind === "domain_failure") {
    return {
      kind: "domain_failure",
      code: transition.code,
      state: discardClothingAppearance(state, input.callId),
    };
  }
  const committed = commitAppearanceAfter(
    { agents: transition.state.agents, pending: state.pending },
    input.callId,
    { agentId: input.agentId, validate: input.validate },
  );
  const completed = combine({ ...transition.state, agents: committed.agents }, committed);
  // 返回完成结果前复核最终状态：外观快照引用的穿着集合必须与转移后的物品归属一致。
  assertItemAppearanceInvariants(itemState(completed), input.capacityLimit);
  return { kind: "completed", state: completed };
}
