import { z } from "zod";

import {
  CapabilityListSchema,
  ClothingStyleAnchorSchema,
  ItemCapacityUnitsSchema,
  ItemDefinitionIdSchema,
  ItemDefinitionVersionSchema,
  ItemInstanceSchema,
  type ClothingStyleAnchor,
  type ItemCapacityUnits,
  type ItemDefinitionId,
} from "@god-sim/protocol";

export const ItemKindSchema = z.enum(["generic", "clothing"]);
export type ItemKind = z.infer<typeof ItemKindSchema>;

/**
 * 物品作为世界实体出现时的占格语义。角色没有碰撞体积；物品只有在
 * 被放置到世界坐标后，才由模拟按该声明参与移动阻挡检查。
 */
export const ItemCollisionSchema = z.enum(["passable", "solid"]);
export type ItemCollision = z.infer<typeof ItemCollisionSchema>;

/**
 * 物品定义的可序列化声明部分。容量占用只声明单件值，实例数量由世界按整数乘法计算；
 * 样式锚点只有 clothing 类才允许出现，加载时一并拒绝未知字段。
 */
export const ItemDefinitionDeclarationSchema = z
  .object({
    id: ItemDefinitionIdSchema,
    version: ItemDefinitionVersionSchema,
    displayName: z.string().min(1).max(160),
    kind: ItemKindSchema,
    tags: z.array(z.string().min(1).max(128)),
    capabilities: CapabilityListSchema,
    capacityUnits: ItemCapacityUnitsSchema,
    collision: ItemCollisionSchema,
    clothing: ClothingStyleAnchorSchema.optional(),
  })
  .strict()
  .superRefine((value, context) => {
    if (value.kind === "clothing" && value.clothing === undefined) {
      context.addIssue({
        code: "custom",
        path: ["clothing"],
        message: "Clothing item requires a style anchor",
      });
    }
    if (value.kind !== "clothing" && value.clothing !== undefined) {
      context.addIssue({
        code: "custom",
        path: ["clothing"],
        message: "Generic item cannot declare a clothing style anchor",
      });
    }
  });
export type ItemDefinitionDeclaration = z.infer<typeof ItemDefinitionDeclarationSchema>;

export function parseItemDefinitionDeclaration(value: unknown): ItemDefinitionDeclaration {
  return ItemDefinitionDeclarationSchema.parse(value);
}

export interface ItemDefinition<State = unknown> {
  readonly id: ItemDefinitionId;
  readonly version: string;
  readonly displayName: string;
  readonly kind: ItemKind;
  readonly tags: readonly string[];
  readonly capabilities: readonly string[];
  /** 单件容量占用；实例数量由世界按整数乘法计算。 */
  readonly capacityUnits: ItemCapacityUnits;
  readonly collision: ItemCollision;
  readonly stateSchema: z.ZodType<State>;
  initialState(): State;
  readonly clothing?: ClothingStyleAnchor;
}

export function assertItemDefinition<State>(definition: ItemDefinition<State>): void {
  const { stateSchema, initialState, ...declaration } = definition;
  ItemDefinitionDeclarationSchema.parse(declaration);
  ItemInstanceSchema.shape.state.parse(stateSchema.parse(initialState()));
}
