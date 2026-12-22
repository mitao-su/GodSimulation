import { describe, expect, it } from "vitest";

import {
  AgentIdSchema,
  OperationCallIdSchema,
  type AgentBodyFactsSnapshot,
  type AppearanceAfter,
} from "@god-sim/protocol";

import {
  commitAppearanceAfter,
  discardAppearanceAfter,
  pendingAppearanceAfter,
  stageAppearanceAfter,
  type AppearanceAfterRuntimeState,
} from "./appearance-after";

const alice = AgentIdSchema.parse("alice");
const call = OperationCallIdSchema.parse("operation-call:alice:body");

function section(prefix: string) {
  return {
    head: `${prefix} head`,
    upperBody: `${prefix} upper`,
    lowerBody: `${prefix} lower`,
  };
}

function agent(): AgentBodyFactsSnapshot {
  return {
    agentId: alice,
    bodyFacts: { schemaVersion: 1, hairColor: "black" },
    appearance: {
      wornItemIds: [],
      description: {
        schemaVersion: 1,
        externallyVisible: section("visible-old"),
        internallyHidden: section("hidden-old"),
      },
    },
  };
}

function after(): AppearanceAfter {
  return {
    bodyFacts: { schemaVersion: 1, hairColor: "black" },
    appearance: {
      wornItemIds: [],
      description: {
        schemaVersion: 1,
        externallyVisible: section("visible-new"),
        internallyHidden: section("hidden-new"),
      },
    },
  };
}

function runtime(): AppearanceAfterRuntimeState {
  return { agents: [agent()], pending: new Map() };
}

describe("appearanceAfter staging", () => {
  it("stages without touching the authoritative appearance and rejects double staging", () => {
    const state = stageAppearanceAfter(runtime(), call, after());
    expect(pendingAppearanceAfter(state, call)).toEqual(after());
    expect(state.agents).toEqual(runtime().agents);
    expect(() => stageAppearanceAfter(state, call, after())).toThrow(/already staged/);
  });

  it("keeps one snapshot across a continue fuse and drops it on replace/cancel/failure", () => {
    const staged = stageAppearanceAfter(runtime(), call, after());
    expect(pendingAppearanceAfter(staged, call)).toEqual(after());
    const discarded = discardAppearanceAfter(staged, call);
    expect(pendingAppearanceAfter(discarded, call)).toBeUndefined();
    expect(discarded.agents).toEqual(runtime().agents);
    expect(discardAppearanceAfter(discarded, call)).toEqual(discarded);
  });

  it("commits atomically only after validation and leaves bodyFacts untouched", () => {
    const staged = stageAppearanceAfter(runtime(), call, after());
    const committed = commitAppearanceAfter(staged, call, { agentId: alice, validate: () => true });
    expect(committed.agents[0]!.appearance).toEqual(after().appearance);
    expect(committed.agents[0]!.bodyFacts).toEqual(agent().bodyFacts);
    expect(pendingAppearanceAfter(committed, call)).toBeUndefined();
  });

  it("accepts semantically equal bodyFacts with a different key insertion order", () => {
    const full = {
      schemaVersion: 1 as const,
      hairColor: "black",
      baseHairstyle: "short",
      build: "slim",
      bodyCharacteristics: ["tall"],
      permanentMarks: ["scar"],
    };
    const shuffled = {
      hairColor: "black",
      permanentMarks: ["scar"],
      schemaVersion: 1 as const,
      build: "slim",
      bodyCharacteristics: ["tall"],
      baseHairstyle: "short",
    };
    const state: AppearanceAfterRuntimeState = {
      agents: [{ ...agent(), bodyFacts: full }],
      pending: new Map(),
    };
    const staged = stageAppearanceAfter(state, call, { ...after(), bodyFacts: shuffled });
    const committed = commitAppearanceAfter(staged, call, { agentId: alice, validate: () => true });
    expect(committed.agents[0]!.appearance).toEqual(after().appearance);
    expect(committed.agents[0]!.bodyFacts).toEqual(full);
  });

  it("compares nested body facts structurally without a handwritten field list", () => {
    const base = {
      schemaVersion: 1 as const,
      hairColor: "black",
      bodyCharacteristics: ["tall", "slim"],
    };
    const state: AppearanceAfterRuntimeState = {
      agents: [{ ...agent(), bodyFacts: base }],
      pending: new Map(),
    };
    const nestedDifference = { ...base, bodyCharacteristics: ["tall", "strong"] };
    const rejected = stageAppearanceAfter(state, call, { ...after(), bodyFacts: nestedDifference });
    expect(() =>
      commitAppearanceAfter(rejected, call, { agentId: alice, validate: () => true }),
    ).toThrow(/cannot rewrite bodyFacts/);
    const withUndefined = { schemaVersion: 1 as const, hairColor: "black", bodyCharacteristics: ["tall", "slim"], build: undefined };
    const accepted = stageAppearanceAfter(state, call, { ...after(), bodyFacts: withUndefined });
    expect(() =>
      commitAppearanceAfter(accepted, call, { agentId: alice, validate: () => true }),
    ).not.toThrow();
  });

  it("rejects a failed completion, an unknown call and a bodyFacts rewrite", () => {
    const staged = stageAppearanceAfter(runtime(), call, after());
    expect(() =>
      commitAppearanceAfter(staged, call, { agentId: alice, validate: () => false }),
    ).toThrow(/validation failed/);
    expect(() =>
      commitAppearanceAfter(staged, OperationCallIdSchema.parse("operation-call:other"), {
        agentId: alice,
        validate: () => true,
      }),
    ).toThrow(/No staged/);
    const rewritten = { ...after(), bodyFacts: { schemaVersion: 1 as const, hairColor: "red" } };
    const restaged = stageAppearanceAfter(runtime(), call, rewritten);
    expect(() =>
      commitAppearanceAfter(restaged, call, { agentId: alice, validate: () => true }),
    ).toThrow(/cannot rewrite bodyFacts/);
    expect(restaged.agents).toEqual(runtime().agents);
  });
});
