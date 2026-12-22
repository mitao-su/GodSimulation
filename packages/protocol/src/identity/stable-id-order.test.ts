import { describe, expect, it } from "vitest";

import { compareStableIds } from "./stable-id-order";

describe("compareStableIds", () => {
  it("orders mixed-case and punctuation IDs by code unit, not ICU collation", () => {
    const ids = [
      "alice",
      "Alice",
      "core_speak",
      "core.speak",
      "a-b",
      "a.b",
      "a_b",
    ];
    expect([...ids].sort(compareStableIds)).toEqual([
      "Alice",
      "a-b",
      "a.b",
      "a_b",
      "alice",
      "core.speak",
      "core_speak",
    ]);
  });

  it("keeps a realistic stable ID set in a locale-independent order", () => {
    const ids = [
      "object.test.fridge.use",
      "core.wait",
      "entity:fridge-1",
      "event:starter-world:12",
      "Alice",
      "alice",
    ];
    expect([...ids].sort(compareStableIds)).toEqual([...ids].sort());
    expect(compareStableIds("Alice", "alice")).toBe(-1);
    expect(compareStableIds("core.speak", "core_speak")).toBe(-1);
  });

  it("is antisymmetric and returns zero only for equal IDs", () => {
    expect(compareStableIds("core.wait", "core.wait")).toBe(0);
    expect(compareStableIds("core.wait", "core.read")).toBe(1);
    expect(compareStableIds("core.read", "core.wait")).toBe(-1);
  });

  it("uses UTF-16 code unit order, which differs from code point order outside ASCII", () => {
    const surrogatePair = "\u{1F600}";
    const bmpPrivateUse = "\uE000";
    expect(compareStableIds(surrogatePair, bmpPrivateUse)).toBe(-1);
    expect(surrogatePair.codePointAt(0)! > bmpPrivateUse.codePointAt(0)!).toBe(true);
  });
});
