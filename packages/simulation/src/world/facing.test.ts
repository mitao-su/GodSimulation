import { describe, expect, it } from "vitest";

import { facingToward } from "./facing";

describe("facingToward", () => {
  it("maps adjacent orthogonal steps to their direction", () => {
    expect(facingToward({ x: 1, y: 1 }, { x: 2, y: 1 })).toBe("east");
    expect(facingToward({ x: 1, y: 1 }, { x: 0, y: 1 })).toBe("west");
    expect(facingToward({ x: 1, y: 1 }, { x: 1, y: 2 })).toBe("south");
    expect(facingToward({ x: 1, y: 1 }, { x: 1, y: 0 })).toBe("north");
  });

  it("has no direction for an unchanged coordinate", () => {
    expect(facingToward({ x: 1, y: 1 }, { x: 1, y: 1 })).toBeUndefined();
  });

  it("keeps the dominant axis for a diagonal displacement", () => {
    expect(facingToward({ x: 1, y: 1 }, { x: 3, y: 2 })).toBe("east");
    expect(facingToward({ x: 1, y: 1 }, { x: 1, y: 4 })).toBe("south");
    expect(facingToward({ x: 3, y: 1 }, { x: 1, y: 1 })).toBe("west");
  });
});
