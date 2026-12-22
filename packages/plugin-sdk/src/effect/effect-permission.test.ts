import { describe, expect, it } from "vitest";

import { AgentIdSchema } from "@god-sim/protocol";

import {
  EffectProposalSchema,
  EffectSchema,
  assertEffectPermission,
  type Effect,
} from "./effect-proposal";

const agentId = AgentIdSchema.parse("alice");

function bodyFactsEffect(): Effect {
  return EffectSchema.parse({
    type: "set_body_facts",
    agentId,
    permission: "body_facts_write",
    bodyFacts: { schemaVersion: 1, hairColor: "black" },
  });
}

function ordinaryEffect(): Effect {
  return EffectSchema.parse({
    type: "set_agent_need",
    agentId,
    need: "bladder",
    value: 10,
  });
}

describe("effect body facts permission", () => {
  it("accepts only a structured change with an explicit permission token", () => {
    expect(bodyFactsEffect()).toMatchObject({ type: "set_body_facts", permission: "body_facts_write" });
    expect(() =>
      EffectSchema.parse({ ...bodyFactsEffect(), permission: "clothing_write" }),
    ).toThrow();
    expect(() =>
      EffectSchema.parse({ ...bodyFactsEffect(), bodyFacts: { schemaVersion: 2 } }),
    ).toThrow();
    expect(() => EffectSchema.parse({ ...bodyFactsEffect(), extra: true })).toThrow();
    expect(() =>
      EffectProposalSchema.parse({ effects: [bodyFactsEffect(), ordinaryEffect()] }),
    ).not.toThrow();
  });

  it("blocks bodyFacts writes without a declared permission and leaves other effects alone", () => {
    expect(() => assertEffectPermission(ordinaryEffect(), [])).not.toThrow();
    expect(() => assertEffectPermission(bodyFactsEffect(), ["body_facts_write"])).not.toThrow();
    expect(() => assertEffectPermission(bodyFactsEffect(), [])).toThrow(
      /requires declared permission body_facts_write/,
    );
  });
});
