import type {
  Coordinate,
  DirectionProjectionInput,
  PerceptionDistanceBand,
  RelativeDirection,
} from "@god-sim/protocol";

import { relativeDirection } from "../audition/relative-direction";

/** 360° 视觉的格距，不区分朝向、不做浮点运算。 */
export function chebyshevDistance(left: Coordinate, right: Coordinate): number {
  return Math.max(Math.abs(left.x - right.x), Math.abs(left.y - right.y));
}

function assertVisionRadius(radius: number): void {
  if (!Number.isInteger(radius) || radius < 0) {
    throw new Error("Vision radius must be a nonnegative integer");
  }
}

/** 视线半径由调用方从世界锁定的规则集传入，本模块不内置后备数值。 */
export function isWithinVisionRadius(
  observerPosition: Coordinate,
  targetPosition: Coordinate,
  radius: number,
): boolean {
  assertVisionRadius(radius);
  return chebyshevDistance(observerPosition, targetPosition) <= radius;
}

export function projectDirection(input: DirectionProjectionInput): RelativeDirection {
  return relativeDirection(input.targetPosition, input.observerPosition, input.observerFacing);
}

export function projectDistanceBand(
  distance: number,
  radius: number,
): PerceptionDistanceBand {
  assertVisionRadius(radius);
  if (!Number.isInteger(distance) || distance < 0) {
    throw new Error("Distance must be a nonnegative integer");
  }
  if (distance === 0) return "immediate";
  return distance <= radius ? "near" : "far";
}
