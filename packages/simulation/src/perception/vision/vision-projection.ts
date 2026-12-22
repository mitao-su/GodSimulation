import {
  ContinuousVisualStateSchema,
  MovementTrajectorySchema,
  NearbyObservationSchema,
  VisibleAgentProjectionSchema,
  VisibleObjectProjectionSchema,
  compareStableIds,
  type ContinuousVisualState,
  type Coordinate,
  type EntityId,
  type ExternallyVisibleAppearance,
  type Facing,
  type JsonValue,
  type MovementTrajectory,
  type MovementTrajectoryPoint,
  type NearbyObservation,
  type PublicBehaviorProjection,
} from "@god-sim/protocol";

import {
  chebyshevDistance,
  isWithinVisionRadius,
  projectDirection,
  projectDistanceBand,
} from "./direction-projection";

export type VisionEntityCandidate =
  | {
      readonly kind: "agent";
      readonly entityId: EntityId;
      readonly position: Coordinate;
      readonly displayName: string;
      readonly publicBehavior: PublicBehaviorProjection;
      readonly externallyVisible: ExternallyVisibleAppearance;
    }
  | {
      readonly kind: "object";
      readonly entityId: EntityId;
      readonly position: Coordinate;
      readonly category: string;
      readonly publicState: JsonValue;
    };

export interface VisionProjectionInput {
  readonly observerPosition: Coordinate;
  readonly observerFacing: Facing;
  readonly radius: number;
  readonly visibleCells: ReadonlySet<string>;
  readonly entities: readonly VisionEntityCandidate[];
}

export function visionCellKey(position: Coordinate): string {
  return `${position.x},${position.y}`;
}

/**
 * 把权威 LOS 结果、显式视觉半径与公开投影合成连续视觉状态。
 * 范围外或被遮挡的实体不进入投影，方位与距离带只由坐标和朝向派生。
 */
export function projectVisualEntities(input: VisionProjectionInput): ContinuousVisualState {
  const visibleEntities: ContinuousVisualState["visibleEntities"][number][] = [];
  for (const entity of input.entities) {
    if (!isWithinVisionRadius(input.observerPosition, entity.position, input.radius)) continue;
    if (!input.visibleCells.has(visionCellKey(entity.position))) continue;
    const direction = projectDirection({
      observerPosition: input.observerPosition,
      observerFacing: input.observerFacing,
      targetPosition: entity.position,
    });
    const distanceBand = projectDistanceBand(
      chebyshevDistance(input.observerPosition, entity.position),
      input.radius,
    );
    if (entity.kind === "agent") {
      visibleEntities.push({
        kind: "agent" as const,
        agent: VisibleAgentProjectionSchema.parse({
          agentId: entity.entityId,
          displayName: entity.displayName,
          direction,
          distanceBand,
          publicBehavior: entity.publicBehavior,
          externallyVisible: entity.externallyVisible,
        }),
      });
    } else {
      visibleEntities.push({
        kind: "object" as const,
        object: VisibleObjectProjectionSchema.parse({
          entityId: entity.entityId,
          category: entity.category,
          direction,
          distanceBand,
          publicState: entity.publicState,
        }),
      });
    }
  }
  visibleEntities.sort(
    (left, right) =>
      compareStableIds(left.kind, right.kind) ||
      compareStableIds(
        left.kind === "agent" ? left.agent.agentId : left.object.entityId,
        right.kind === "agent" ? right.agent.agentId : right.object.entityId,
      ),
  );
  return ContinuousVisualStateSchema.parse({ visibleEntities });
}

/**
 * 消费轨迹上每个实际经过的格子的视线结果并集；按类别与实体略去重复内容，
 * 不假设「每 Tick 最多一格」，也不把采样点或坐标写进观察结果。
 */
export function collectTrajectoryObservations(
  trajectory: MovementTrajectory,
  observationsAt: (point: MovementTrajectoryPoint) => readonly NearbyObservation[],
): readonly NearbyObservation[] {
  const parsed = MovementTrajectorySchema.parse(trajectory);
  const merged = new Map<string, Map<string, NearbyObservation>>();
  for (const point of parsed.points) {
    for (const candidate of observationsAt(point)) {
      const observation = NearbyObservationSchema.parse(candidate);
      const byEntity = merged.get(observation.category) ?? new Map<string, NearbyObservation>();
      merged.set(observation.category, byEntity);
      if (!byEntity.has(observation.entityId)) byEntity.set(observation.entityId, observation);
    }
  }
  return [...merged.values()]
    .flatMap((byEntity) => [...byEntity.values()])
    .sort(
      (left, right) =>
        compareStableIds(left.category, right.category) ||
        compareStableIds(left.entityId, right.entityId),
    );
}
