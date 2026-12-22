import {
  OperationEffectPermissionsSchema,
  compareStableIds,
  type EffectPermission,
} from "@god-sim/protocol";

import type { PluginRegistry } from "../world/plugin-registry";
import type { AgentState } from "../world/world-state";

/**
 * 唯一的效果写权限读取口：只从角色插件权威定义上已挂载 operation 的 permissions 声明读取，
 * 绝不从插件提交的 effect 载荷或世界状态推断授权。
 */
export function readDeclaredEffectPermissions(
  registry: PluginRegistry,
  agent: AgentState,
): readonly EffectPermission[] {
  const definition = registry.getAgent(agent.definitionId)?.definition;
  if (!definition) {
    throw new Error(`Unknown agent definition ${agent.definitionId}`);
  }
  const declared = new Set<EffectPermission>();
  for (const operation of definition.operations) {
    for (const permission of OperationEffectPermissionsSchema.parse(
      operation.permissions ?? [],
    )) {
      declared.add(permission);
    }
  }
  return [...declared].sort(compareStableIds);
}
