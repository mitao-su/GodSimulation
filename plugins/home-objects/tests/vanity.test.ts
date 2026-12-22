import { describe, expect, it } from "vitest";

import {
  InteractionContextSchema,
  ObservationContextSchema,
} from "@god-sim/plugin-sdk";
import { AppearanceAfterSchema, EntityIdSchema, OperationManualSchema } from "@god-sim/protocol";

import homeObjectsPlugin from "../src/index";
import { fixedFurnitureDefinitions } from "../src/objects/fixed-furniture";
import { vanityDefinition } from "../src/objects/vanity/definition";
import { makeupArgumentsSchema } from "../src/objects/vanity/interactions";

const context = InteractionContextSchema.parse({
  worldTick: 12,
  trigger: "active_command",
  object: { entityId: "bathroom-vanity", version: 3 },
  actor: {
    agentId: "alice",
    position: { x: 16, y: 8 },
    needs: { bladder: 40 },
  },
  distance: 0,
});

const visionContext = ObservationContextSchema.parse({
  kind: "vision",
  observerAgentId: "alice",
});

const makeup = vanityDefinition.interactions[0]!;
const manual = OperationManualSchema.parse(makeup.manual);
const argumentsValue = makeupArgumentsSchema.parse({
  targetEntityId: EntityIdSchema.parse("bathroom-vanity"),
  appearanceAfter: AppearanceAfterSchema.parse({
    bodyFacts: { schemaVersion: 1, hairColor: "black" },
    appearance: {
      wornItemIds: [],
      description: {
        schemaVersion: 1,
        externallyVisible: { head: "a", upperBody: "b", lowerBody: "c" },
        internallyHidden: { head: "d", upperBody: "e", lowerBody: "f" },
      },
    },
  }),
});

describe("vanity makeup declaration", () => {
  it("passes the hosted operation contract when the plugin is registered", () => {
    expect(homeObjectsPlugin.objects).toContain(vanityDefinition);
    expect(homeObjectsPlugin.manifest.objectDefinitionIds).toContain("home.vanity");
  });

  it("declares the makeup operation on the furniture host with a target capability", () => {
    expect(makeup.id).toBe("apply_makeup");
    expect(manual.operationId).toBe("object.home.vanity.apply_makeup");
    expect(manual.taskSlots).toEqual(["BODY"]);
    expect(makeup.target).toEqual({
      kind: "object",
      requiredCapabilities: ["approachable"],
    });
    expect(manual.target).toEqual(makeup.target);
    expect(vanityDefinition.capabilities).toContain("approachable");
    expect(fixedFurnitureDefinitions.map((definition) => definition.id)).not.toContain(
      "home.vanity",
    );
  });

  it("requires the complete six-field appearanceAfter and canonical target id", () => {
    expect(makeupArgumentsSchema.safeParse({ targetEntityId: "bathroom-vanity" }).success).toBe(
      false,
    );
    const after = AppearanceAfterSchema.parse({
      bodyFacts: { schemaVersion: 1, hairColor: "black" },
      appearance: {
        wornItemIds: [],
        description: {
          schemaVersion: 1,
          externallyVisible: { head: "a", upperBody: "b", lowerBody: "c" },
          internallyHidden: { head: "d", upperBody: "e", lowerBody: "f" },
        },
      },
    });
    const parsed = makeupArgumentsSchema.parse({
      targetEntityId: EntityIdSchema.parse("bathroom-vanity"),
      appearanceAfter: after,
    });
    expect(parsed.appearanceAfter).toEqual(after);
    expect(
      makeupArgumentsSchema.safeParse({
        targetEntityId: "bathroom-vanity",
        appearanceAfter: after,
        extra: true,
      }).success,
    ).toBe(false);
    expect(manual.parametersSchema).toHaveProperty("properties.appearanceAfter");
    expect(manual.parametersSchema).toHaveProperty("properties.targetEntityId");
  });

  it("keeps the manual static and its failure codes inside the closed catalog", () => {
    const codes = makeup.domainFailures.map((failure) => failure.code);
    expect(codes).toEqual(["out_of_range", "occupied"]);
    expect(manual.worldPreconditions.map((entry) => entry.failureCode)).toEqual(codes);
    expect(manual.summary).not.toMatch(/occupied|available|distance|capacity/i);
    // 化妆不声明 bodyFacts 写权限；缺失 permissions 即空授权。
    expect(makeup.permissions ?? []).toEqual([]);
  });

  it("checks occupancy on the first step and releases it on every terminal path", () => {
    expect(makeup.canStart({ occupiedBy: "bob" }, context, argumentsValue)).toMatchObject({
      available: false,
      reasonCode: "occupied",
    });
    expect(makeup.canStart({ occupiedBy: null }, context, argumentsValue)).toEqual({
      available: true,
    });
    expect(makeup.start?.({ occupiedBy: null }, context, argumentsValue).effects).toEqual([
      {
        type: "reserve_occupancy",
        entityId: "bathroom-vanity",
        agentId: "alice",
        expectedObjectVersion: 3,
      },
    ]);
    const release = [
      {
        type: "release_occupancy",
        entityId: "bathroom-vanity",
        agentId: "alice",
        expectedObjectVersion: 3,
      },
    ];
    expect(makeup.complete({ occupiedBy: "alice" }, context, argumentsValue).effects).toEqual(
      release,
    );
    expect(
      makeup.fail({ occupiedBy: "alice" }, context, argumentsValue, "out_of_range").effects,
    ).toEqual(release);
    expect(makeup.cancel({ occupiedBy: "alice" }, context, argumentsValue).effects).toEqual(
      release,
    );
    expect(
      makeup.fail({ occupiedBy: "bob" }, context, argumentsValue, "occupied").effects,
    ).toEqual([]);
  });

  it("reports current availability without leaking private appearance state", () => {
    expect(vanityDefinition.observe({ occupiedBy: "bob" }, visionContext)).toMatchObject({
      interactionAvailability: [
        { interactionId: "apply_makeup", available: false, reasonCode: "occupied" },
      ],
    });
    expect(vanityDefinition.observe({ occupiedBy: null }, visionContext)).toMatchObject({
      interactionAvailability: [{ interactionId: "apply_makeup", available: true }],
    });
  });
});
