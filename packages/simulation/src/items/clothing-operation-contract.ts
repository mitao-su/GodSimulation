import { z } from "zod";

import {
  AppearanceAfterSchema,
  EntityIdSchema,
  OperationManualSchema,
  SimulationRulesLockSchema,
  type OperationId,
  type OperationManual,
  type SimulationRulesLock,
} from "@god-sim/protocol";
import { operationParametersJsonSchema } from "@god-sim/plugin-sdk";

import {
  ClothingTransitionFailureCodeSchema,
  type ClothingTransitionFailureCode,
} from "./clothing-transition";

/** 三个角色自身衣物 operation；梳妆台化妆由家具宿主另行声明。 */
export const ClothingOperationIds = ["core.wear", "core.undress", "core.adjust_clothing"] as const;

const ClothingOperationArgumentsSchema = z
  .object({
    itemId: EntityIdSchema,
    appearanceAfter: AppearanceAfterSchema,
  })
  .strict();

export const WearOperationArgumentsSchema = ClothingOperationArgumentsSchema;
export const UndressOperationArgumentsSchema = ClothingOperationArgumentsSchema;
export const AdjustClothingOperationArgumentsSchema = ClothingOperationArgumentsSchema.extend({
  arrangement: z.string().min(1).max(1_000),
}).strict();

/** 说明书只描述参数、目标需求、失败原因和用法，不含当前容量/穿着/距离/占用或家具状态。 */
export function buildClothingOperationManual(
  operationId: OperationId,
  displayName: string,
  summary: string,
  argumentsSchema: z.ZodType,
  failureCodes: readonly ClothingTransitionFailureCode[],
): OperationManual {
  const codes = ClothingTransitionFailureCodeSchema.array().parse(failureCodes);
  return OperationManualSchema.parse({
    operationId,
    displayName,
    summary,
    taskSlots: ["BODY"],
    parametersSchema: operationParametersJsonSchema(argumentsSchema),
    target: { kind: "none" },
    duration: { kind: "indeterminate" },
    worldPreconditions: codes.map((failureCode) => ({
      failureCode,
      description: `Declared domain failure ${failureCode}.`,
    })),
  });
}

/** 容量上限唯一来源是世界锁定的规则集，不照抄常量、不从世界状态推断。 */
export function readCarryCapacityLimit(rulesLock: SimulationRulesLock): number {
  const parsed = SimulationRulesLockSchema.parse(rulesLock);
  return parsed.rules.inventory.capacityUnits;
}

/** 四类外观操作都不声明 bodyFacts 写权限；缺失 permissions 即空授权。 */
export const ClothingOperationPermissions: readonly [] = [];
