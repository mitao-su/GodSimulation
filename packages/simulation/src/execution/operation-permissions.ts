import {
  OperationEffectPermissionsSchema,
  compareStableIds,
  type EffectPermission,
} from "@god-sim/protocol";

import type { PluginRegistry } from "../world/plugin-registry";
import type { AgentState } from "../world/world-state";

/**
 * 唯一的效果写权限读取口：只从角色插件权威定义上「发出该效果的那个 operation」的 permissions 声明读取，
 * 绝不取所有已挂载 operation 的并集，也不从 effect 载荷或世界状态推断授权。
 */
export function readDeclaredEffectPermissions(
  registry: PluginRegistry,
  agent: AgentState,
  operationId: string,
): readonly EffectPermission[] {
  const definition = registry.getAgent(agent.definitionId)?.definition;
  if (!definition) {
    throw new Error(`Unknown agent definition ${agent.definitionId}`);
  }
  const operation = definition.operations.find(
    (candidate) => candidate.operationId === operationId,
  );
  if (!operation) {
    throw new Error(`Operation ${operationId} is not mounted on ${agent.definitionId}`);
  }
  return [...new Set(OperationEffectPermissionsSchema.parse(operation.permissions ?? []))].sort(
    compareStableIds,
  );
}
