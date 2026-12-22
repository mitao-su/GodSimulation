import type { Coordinate, Facing } from "../world/coordinate";
import type { RelativeDirection } from "./perception-contract";

/** (right, forward) 在观察者自身朝向坐标系中的八个单位候选方向，顺序即选中优先级。 */
const LOCAL_DIRECTIONS: readonly {
  readonly right: number;
  readonly forward: number;
  readonly direction: RelativeDirection;
}[] = [
  { right: 0, forward: 1, direction: "front" },
  { right: 1, forward: 1, direction: "front_right" },
  { right: 1, forward: 0, direction: "right" },
  { right: 1, forward: -1, direction: "back_right" },
  { right: 0, forward: -1, direction: "back" },
  { right: -1, forward: -1, direction: "back_left" },
  { right: -1, forward: 0, direction: "left" },
  { right: -1, forward: 1, direction: "front_left" },
];

function toLocal(dx: number, dy: number, facing: Facing): {
  readonly right: number;
  readonly forward: number;
} {
  switch (facing) {
    case "north":
      return { right: dx, forward: -dy };
    case "east":
      return { right: dy, forward: dx };
    case "south":
      return { right: -dx, forward: dy };
    case "west":
      return { right: -dy, forward: -dx };
  }
}

/**
 * 把目标相对于观察者的坐标差映射为大致相对方位。
 * 只做整数点积比较，不引入浮点角度，保证恢复与回放得到同一结果。
 */
export function relativeDirection(
  targetPosition: Coordinate,
  observerPosition: Coordinate,
  observerFacing: Facing,
): RelativeDirection {
  const dx = targetPosition.x - observerPosition.x;
  const dy = targetPosition.y - observerPosition.y;
  if (dx === 0 && dy === 0) return "same_position";
  const local = toLocal(dx, dy, observerFacing);
  let best = LOCAL_DIRECTIONS[0]!;
  let bestScore = -1;
  for (const candidate of LOCAL_DIRECTIONS) {
    const dot = local.right * candidate.right + local.forward * candidate.forward;
    // 轴向候选长度为 1、对角候选长度为 √2；带符号平方后等价于比较 cos，全程整数。
    const lengthSquared = candidate.right === 0 || candidate.forward === 0 ? 1 : 2;
    const score = (dot * Math.abs(dot) * 2) / lengthSquared;
    if (score > bestScore) {
      bestScore = score;
      best = candidate;
    }
  }
  return best.direction;
}
