import type { ObjectDefinition } from "@god-sim/plugin-sdk";

import { applyMakeupInteraction } from "./interactions";
import { observeVanity } from "./observable-state";
import { VanityStateSchema, type VanityState } from "./state";

/** 化妆 operation 由梳妆台家具声明，核心不把它挂到角色自身。 */
export const vanityDefinition: ObjectDefinition<VanityState> = {
  id: "home.vanity",
  version: "0.1.0",
  stateVersion: 1,
  displayName: "Bathroom vanity",
  tags: ["home", "bathroom", "furniture", "occupiable"],
  capabilities: ["approachable", "observable"],
  stateSchema: VanityStateSchema,
  initialState: () => ({ occupiedBy: null }),
  resourceId: "modern-pixel.vanity",
  placement: {
    kind: "cell",
    footprint: [{ x: 0, y: 0 }],
    interactionOffsets: [{ x: 0, y: 1 }],
  },
  collision: {
    blocksMovement: () => true,
  },
  occupancy: {
    capacity: 1,
    occupant: (state) => state.occupiedBy,
    withOccupant: (state, occupant) => ({ ...state, occupiedBy: occupant }),
  },
  interactions: [applyMakeupInteraction],
  observe: observeVanity,
};
