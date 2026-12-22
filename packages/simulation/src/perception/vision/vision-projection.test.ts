import { describe, expect, it } from "vitest";

import {
  EntityIdSchema,
  MovementTrajectorySchema,
  NearbyObservationSchema,
  type Coordinate,
  type ExternallyVisibleAppearance,
  type PublicBehaviorProjection,
} from "@god-sim/protocol";

import {
  chebyshevDistance,
  isWithinVisionRadius,
  projectDirection,
  projectDistanceBand,
} from "./direction-projection";
import { collectTrajectoryObservations, projectVisualEntities } from "./vision-projection";

const appearance: ExternallyVisibleAppearance = {
  head: "short hair",
  upperBody: "blue jacket",
  lowerBody: "jeans",
};
const visibleBehavior: PublicBehaviorProjection = { kind: "visible", label: "walking" };
const origin: Coordinate = { x: 2, y: 2 };

function cells(...positions: Coordinate[]): ReadonlySet<string> {
  return new Set(positions.map((position) => `${position.x},${position.y}`));
}

function agentAt(position: Coordinate, displayName = "Alice") {
  return {
    kind: "agent" as const,
    entityId: EntityIdSchema.parse("alice"),
    position,
    displayName,
    publicBehavior: visibleBehavior,
    externallyVisible: appearance,
  };
}

function objectAt(position: Coordinate, category = "furniture") {
  return {
    kind: "object" as const,
    entityId: EntityIdSchema.parse("fridge-1"),
    position,
    category,
    publicState: { status: "closed" },
  };
}

describe("vision direction projection", () => {
  it("keeps 360-degree vision independent of facing", () => {
    for (const facing of ["north", "east", "south", "west"] as const) {
      expect(isWithinVisionRadius(origin, { x: 2, y: 1 }, 1)).toBe(true);
      expect(isWithinVisionRadius(origin, { x: 3, y: 1 }, 1)).toBe(true);
      expect(isWithinVisionRadius(origin, { x: 4, y: 2 }, 1)).toBe(false);
      expect(projectDirection({
        observerPosition: origin,
        observerFacing: facing,
        targetPosition: { x: 2, y: 1 },
      })).toBe(facing === "north" ? "front" : facing === "south" ? "back" : facing === "east" ? "left" : "right");
    }
    expect(chebyshevDistance(origin, { x: 3, y: 3 })).toBe(1);
    expect(projectDistanceBand(0, 1)).toBe("immediate");
    expect(projectDistanceBand(1, 1)).toBe("near");
    expect(projectDistanceBand(2, 1)).toBe("far");
  });

  it("rejects an unbounded or non-integer vision radius", () => {
    expect(() => isWithinVisionRadius(origin, origin, -1)).toThrow(/nonnegative integer/);
    expect(() => projectDistanceBand(0, 1.5)).toThrow(/nonnegative integer/);
  });
});

describe("projectVisualEntities", () => {
  it("excludes out-of-radius and occluded entities without leaking appearance details", () => {
    const state = projectVisualEntities({
      observerPosition: origin,
      observerFacing: "north",
      radius: 1,
      visibleCells: cells(origin, { x: 2, y: 1 }, { x: 3, y: 2 }, { x: 4, y: 2 }, { x: 2, y: 3 }),
      entities: [
        agentAt({ x: 2, y: 1 }),
        objectAt({ x: 3, y: 2 }),
        objectAt({ x: 4, y: 2 }, "appliance"),
      ],
    });

    expect(state.visibleEntities).toHaveLength(2);
    expect(state.visibleEntities[0]).toMatchObject({
      kind: "agent",
      agent: { displayName: "Alice", direction: "front", distanceBand: "near", publicBehavior: visibleBehavior },
    });
    expect(state.visibleEntities[1]).toMatchObject({
      kind: "object",
      object: { category: "furniture", direction: "right", distanceBand: "near" },
    });
    expect(JSON.stringify(state)).not.toContain("internallyHidden");
  });

  it("drops an entity whose cell is blocked by LOS even inside the radius", () => {
    const state = projectVisualEntities({
      observerPosition: origin,
      observerFacing: "north",
      radius: 1,
      visibleCells: cells(origin),
      entities: [agentAt({ x: 2, y: 1 })],
    });
    expect(state.visibleEntities).toEqual([]);
  });

  it("orders visual entities stably regardless of upstream enumeration order", () => {
    const stove = { ...objectAt({ x: 3, y: 2 }), entityId: EntityIdSchema.parse("stove-1") };
    const fridge = { ...objectAt({ x: 2, y: 1 }, "appliance"), entityId: EntityIdSchema.parse("fridge-1") };
    const input = {
      observerPosition: origin,
      observerFacing: "north" as const,
      radius: 1,
      visibleCells: cells(origin, { x: 2, y: 1 }, { x: 3, y: 2 }),
      entities: [stove, agentAt({ x: 2, y: 1 }), fridge],
    };
    const first = projectVisualEntities(input);
    const reversed = projectVisualEntities({ ...input, entities: [...input.entities].reverse() });
    expect(reversed).toEqual(first);
    expect(
      first.visibleEntities.map((entity) =>
        entity.kind === "agent" ? entity.agent.agentId : entity.object.entityId,
      ),
    ).toEqual(["alice", "fridge-1", "stove-1"]);
  });

  it("keeps the observer's own cell as immediate distance", () => {
    const state = projectVisualEntities({
      observerPosition: origin,
      observerFacing: "north",
      radius: 1,
      visibleCells: cells(origin),
      entities: [agentAt(origin)],
    });
    expect(state.visibleEntities[0]).toMatchObject({
      kind: "agent",
      agent: { direction: "same_position", distanceBand: "immediate" },
    });
  });
});

describe("collectTrajectoryObservations", () => {
  const trajectory = MovementTrajectorySchema.parse({
    points: [
      { position: { x: 2, y: 2 }, facing: "north" },
      { position: { x: 2, y: 1 }, facing: "north" },
      { position: { x: 3, y: 1 }, facing: "east" },
    ],
  });

  it("covers every intermediate trajectory point and deduplicates by category and entity", () => {
    const observations = collectTrajectoryObservations(trajectory, (point) => {
      const seen: ReturnType<typeof observation>[] = [];
      if (point.position.x === 2 && point.position.y === 2) seen.push(observation("furniture", "fridge-1"));
      if (point.position.y === 1) seen.push(observation("person", "alice"));
      if (point.position.x === 3 && point.position.y === 1) {
        seen.push(observation("person", "alice"));
        seen.push(observation("appliance", "stove-1"));
      }
      return seen;
    });

    expect(observations.map(({ category, entityId }) => `${category}:${entityId}`)).toEqual([
      "appliance:stove-1",
      "furniture:fridge-1",
      "person:alice",
    ]);
    expect(JSON.stringify(observations)).not.toContain('"x":');
  });

  it("keeps distinct category/entity pairs whose concatenated keys would collide", () => {
    const observations = collectTrajectoryObservations(trajectory, () => [
      observation("a:b", "c"),
      observation("a", "b:c"),
    ]);
    expect(observations.map(({ category, entityId }) => [category, entityId])).toEqual([
      ["a", "b:c"],
      ["a:b", "c"],
    ]);
  });

  it("does not assume one cell per tick", () => {
    const jump = MovementTrajectorySchema.parse({
      points: [
        { position: { x: 0, y: 0 }, facing: "east" },
        { position: { x: 3, y: 0 }, facing: "east" },
      ],
    });
    const visited: string[] = [];
    const observations = collectTrajectoryObservations(jump, (point) => {
      visited.push(`${point.position.x},${point.position.y}`);
      return [observation("furniture", "fridge-1")];
    });
    expect(visited).toEqual(["0,0", "3,0"]);
    expect(observations).toHaveLength(1);
  });
});

function observation(category: string, entityId: string) {
  return NearbyObservationSchema.parse({
    kind: "object",
    entityId,
    category,
    summary: `${category} nearby`,
  });
}
