import manifestJson from "../plugin.json" with { type: "json" };

import { definePlugin, PluginManifestSchema } from "@god-sim/plugin-sdk";

import { fixedFurnitureDefinitions } from "./objects/fixed-furniture";
import { refrigeratorDefinition } from "./objects/refrigerator/definition";
import { toiletDefinition } from "./objects/toilet/definition";
import { vanityDefinition } from "./objects/vanity/definition";

export { refrigeratorDefinition } from "./objects/refrigerator/definition";
export { toiletDefinition } from "./objects/toilet/definition";
export { vanityDefinition } from "./objects/vanity/definition";

export default definePlugin(PluginManifestSchema.parse(manifestJson), {
  objects: [refrigeratorDefinition, toiletDefinition, vanityDefinition, ...fixedFurnitureDefinitions],
  agents: [],
});
