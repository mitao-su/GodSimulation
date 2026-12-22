import { AgentIdSchema, type SoundPropagationInput } from "@god-sim/protocol";
import { describe, expect, it } from "vitest";

import { testSimulationRulesLock } from "../../testing/simulation-test-fixtures";
import { relativeDirection } from "./relative-direction";
import {
  blurSoundPayload,
  calculateReceivedStrength,
  createSoundPropagation,
  propagateSound,
} from "./sound-propagation";

const soundRules = testSimulationRulesLock.rules.sound;
const receiverAgentId = AgentIdSchema.parse("alice");

function input(overrides: Partial<SoundPropagationInput> = {}): SoundPropagationInput {
  return {
    source: { kind: "agent", sourceId: AgentIdSchema.parse("bob") },
    soundRules,
    sourcePosition: { x: 4, y: 2 },
    sourceStrength: soundRules.speakSourceStrength.normal,
    receiverAgentId,
    receiverPosition: { x: 4, y: 3 },
    receiverFacing: "north",
    distanceTiles: 1,
    wallCount: 0,
    openDoorCount: 0,
    closedDoorCount: 0,
    blurSample: 0.5,
    payload: { text: "hello world" },
    ...overrides,
  };
}

describe("relative sound direction", () => {
  it("maps the eight world offsets relative to the receiver facing", () => {
    const at = { x: 5, y: 5 };
    expect(relativeDirection({ x: 5, y: 4 }, at, "north")).toBe("front");
    expect(relativeDirection({ x: 6, y: 4 }, at, "north")).toBe("front_right");
    expect(relativeDirection({ x: 6, y: 5 }, at, "north")).toBe("right");
    expect(relativeDirection({ x: 6, y: 6 }, at, "north")).toBe("back_right");
    expect(relativeDirection({ x: 5, y: 6 }, at, "north")).toBe("back");
    expect(relativeDirection({ x: 4, y: 6 }, at, "north")).toBe("back_left");
    expect(relativeDirection({ x: 4, y: 5 }, at, "north")).toBe("left");
    expect(relativeDirection({ x: 4, y: 4 }, at, "north")).toBe("front_left");
    expect(relativeDirection(at, at, "north")).toBe("same_position");
  });

  it("rotates the same world offset with the receiver facing", () => {
    const source = { x: 6, y: 5 };
    const receiver = { x: 5, y: 5 };
    expect(relativeDirection(source, receiver, "east")).toBe("front");
    expect(relativeDirection(source, receiver, "south")).toBe("left");
    expect(relativeDirection(source, receiver, "west")).toBe("back");
    expect(relativeDirection(source, receiver, "north")).toBe("right");
  });
});

describe("sound propagation", () => {
  it("derives all attenuation from the locked sound rules", () => {
    expect(calculateReceivedStrength(input())).toBe(1.75);
    expect(calculateReceivedStrength(input({ distanceTiles: 4 }))).toBe(1);
    expect(calculateReceivedStrength(input({ distanceTiles: 100 }))).toBe(0);
  });

  it("gives the three speak volumes distinct deterministic strengths and deliveries", () => {
    const quiet = propagateSound(input({ sourceStrength: soundRules.speakSourceStrength.quiet }));
    const normal = propagateSound(input({ sourceStrength: soundRules.speakSourceStrength.normal }));
    const loud = propagateSound(input({ sourceStrength: soundRules.speakSourceStrength.loud }));

    expect(quiet).toMatchObject({ delivery: "muffled", receivedStrength: 0.75 });
    expect(normal).toMatchObject({ delivery: "delivered", receivedStrength: 1.75 });
    expect(loud).toMatchObject({ delivery: "delivered", receivedStrength: 3.75 });
  });

  it("decreases strength for no occlusion, a closed door and a wall", () => {
    const clear = calculateReceivedStrength(input());
    const closedDoor = calculateReceivedStrength(input({ closedDoorCount: 1 }));
    const wall = calculateReceivedStrength(input({ wallCount: 1 }));

    expect(clear).toBeGreaterThan(closedDoor);
    expect(closedDoor).toBeGreaterThan(wall);
    expect(closedDoor).toBe(1);
    expect(wall).toBe(0.75);
  });

  it("changes the result as soon as a door opens", () => {
    const closed = propagateSound(input({ closedDoorCount: 1 }));
    const open = propagateSound(input({ openDoorCount: 1 }));

    expect(closed).toMatchObject({ delivery: "delivered", receivedStrength: 1 });
    expect(open).toMatchObject({ delivery: "delivered", receivedStrength: 1.65 });
    expect(open).not.toEqual(closed);
  });

  it("keeps authority and direction for delivered and muffled, hides everything for silent", () => {
    const delivered = propagateSound(input());
    expect(delivered).toMatchObject({
      delivery: "delivered",
      source: { kind: "agent", sourceId: "bob" },
      relativeDirection: "front",
      payload: { text: "hello world" },
    });

    const muffled = propagateSound(input({ sourceStrength: soundRules.speakSourceStrength.quiet }));
    expect(muffled).toMatchObject({
      delivery: "muffled",
      contentClarity: "distance_unclear",
      source: { kind: "agent", sourceId: "bob" },
      relativeDirection: "front",
    });
    if (muffled.delivery !== "muffled") throw new Error("Expected muffled delivery");
    expect(muffled.payload).not.toEqual({ text: "hello world" });

    const silent = propagateSound(input({ distanceTiles: 100 }));
    expect(silent).toEqual({ delivery: "silent", receiverAgentId });
  });

  it("blurs content deterministically from the world random sample", () => {
    const payload = { text: "hello world", nested: { line: "second line" } };
    const first = blurSoundPayload(payload, 0.25);
    expect(blurSoundPayload(payload, 0.25)).toEqual(first);
    expect(blurSoundPayload(payload, 0.75)).not.toEqual(first);
    expect(first.text).not.toBe(payload.text);
    expect(first.text).toHaveLength(payload.text.length);
  });

  it("lets the world random sample alone decide how much content is masked", () => {
    const payload = { text: "abcdefghij" };
    expect(blurSoundPayload(payload, 0)).toEqual(payload);
    expect(blurSoundPayload(payload, 1)).toEqual({ text: "…".repeat(payload.text.length) });
    const masked = (sample: number) =>
      (blurSoundPayload(payload, sample).text as string).split("…").length - 1;
    expect(masked(0.75)).toBeGreaterThan(masked(0.25));
  });

  it("does not drift after a snapshot-style round trip or repeated replay", () => {
    const original = input({ sourceStrength: soundRules.speakSourceStrength.quiet });
    const restored = JSON.parse(JSON.stringify(original)) as SoundPropagationInput;
    const port = createSoundPropagation();

    expect(propagateSound(restored)).toEqual(propagateSound(original));
    expect(port.propagate(restored)).toEqual(propagateSound(original));
    expect(port.propagate(restored)).toEqual(port.propagate(restored));
  });

  it("rejects inputs that violate the propagation contract", () => {
    expect(() => propagateSound(input({ blurSample: 2 }))).toThrow();
    expect(() => propagateSound(input({ wallCount: -1 }))).toThrow();
  });
});
