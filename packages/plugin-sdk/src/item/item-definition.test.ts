import { describe, expect, it } from "vitest";
import { z } from "zod";
import { ItemDefinitionIdSchema } from "@god-sim/protocol";

import { assertItemDefinition, parseItemDefinitionDeclaration } from "./item-definition";

describe("item definition skeleton", () => {
  it("requires a style anchor for clothing and validates integer capacity", () => {
    expect(() =>
      assertItemDefinition({
        id: ItemDefinitionIdSchema.parse("clothing.shirt"),
        version: "1",
        displayName: "Shirt",
        kind: "clothing",
        tags: ["clothing"],
        capabilities: ["wearable"],
        capacityUnits: 1,
        collision: "passable",
        stateSchema: z.object({}).strict(),
        initialState: () => ({}),
      }),
    ).toThrow(/style anchor/);
  });

  it("accepts generic definitions and rejects fractional capacity", () => {
    const definition = {
      id: ItemDefinitionIdSchema.parse("item.apple"),
      version: "1",
      displayName: "Apple",
      kind: "generic" as const,
      tags: ["food"],
      capabilities: ["edible"],
      capacityUnits: 1,
      collision: "passable" as const,
      stateSchema: z.object({}).strict(),
      initialState: () => ({}),
    };
    expect(() => assertItemDefinition(definition)).not.toThrow();
    expect(() => assertItemDefinition({ ...definition, capacityUnits: 0.5 })).toThrow();
    expect(() => assertItemDefinition({ ...definition, version: "" })).toThrow();
    expect(() => assertItemDefinition({ ...definition, capabilities: ["food", "food"] })).toThrow();
  });

  it.each(["passable", "solid"] as const)("accepts %s collision", (collision) => {
    const definition = {
      id: ItemDefinitionIdSchema.parse("item.apple"),
      version: "1",
      displayName: "Apple",
      kind: "generic" as const,
      tags: ["food"],
      capabilities: ["edible"],
      capacityUnits: 1,
      collision,
      stateSchema: z.object({}).strict(),
      initialState: () => ({}),
    };
    expect(() => assertItemDefinition(definition)).not.toThrow();
  });

  it("rejects an unknown collision value", () => {
    const definition = {
      id: ItemDefinitionIdSchema.parse("item.apple"),
      version: "1",
      displayName: "Apple",
      kind: "generic" as const,
      tags: ["food"],
      capabilities: ["edible"],
      capacityUnits: 1,
      collision: "ghost",
      stateSchema: z.object({}).strict(),
      initialState: () => ({}),
    } as never;
    expect(() => assertItemDefinition(definition)).toThrow();
  });

  it("uses one validation口径 for declarative fields and runtime state", () => {
    const definition = {
      id: ItemDefinitionIdSchema.parse("item.apple"),
      version: "1",
      displayName: "A".repeat(161),
      kind: "generic" as const,
      tags: ["food"],
      capabilities: ["edible"],
      capacityUnits: 1,
      collision: "passable" as const,
      stateSchema: z.object({}).strict(),
      initialState: () => ({}),
    };
    expect(() => assertItemDefinition(definition)).toThrow();
    expect(() => assertItemDefinition({ ...definition, displayName: "Apple" })).not.toThrow();
  });

  it("loads a strict declarative definition and rejects fractional capacity", () => {
    const declaration = {
      id: "item.apple",
      version: "1",
      displayName: "Apple",
      kind: "generic",
      tags: ["food"],
      capabilities: ["edible"],
      capacityUnits: 1,
      collision: "passable",
    };
    expect(parseItemDefinitionDeclaration(declaration)).toEqual(declaration);
    expect(() => parseItemDefinitionDeclaration({ ...declaration, capacityUnits: 0.5 })).toThrow();
    expect(() => parseItemDefinitionDeclaration({ ...declaration, extra: true })).toThrow();
  });

  it("requires a style anchor for clothing declarations and refuses it on generic ones", () => {
    const anchor = {
      schemaVersion: 1,
      description: "blue cotton shirt",
      bodyRegions: ["upper_body"],
    };
    const clothing = {
      id: "clothing.shirt",
      version: "1",
      displayName: "Shirt",
      kind: "clothing",
      tags: ["clothing"],
      capabilities: ["wearable"],
      capacityUnits: 1,
      collision: "passable",
      clothing: anchor,
    };
    expect(parseItemDefinitionDeclaration(clothing)).toEqual(clothing);
    expect(() => parseItemDefinitionDeclaration({ ...clothing, clothing: undefined })).toThrow(
      /style anchor/,
    );
    expect(() =>
      parseItemDefinitionDeclaration({ ...clothing, kind: "generic", clothing: anchor }),
    ).toThrow(/cannot declare/);
  });
});
