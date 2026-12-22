import {
  SoundPropagationInputSchema,
  type JsonObject,
  type JsonValue,
  type SoundPropagationInput,
  type SoundPropagationPort,
  type SoundPropagationResult,
} from "@god-sim/protocol";

import { relativeDirection } from "./relative-direction";

/** 距离衰减与墙/门遮挡衰减全部来自世界锁定的声音规则，不另设备用数值。 */
export function calculateReceivedStrength(input: SoundPropagationInput): number {
  const { soundRules } = input;
  const attenuation =
    input.distanceTiles * soundRules.attenuationPerTile +
    input.wallCount * soundRules.attenuationPerWall +
    input.openDoorCount * soundRules.attenuationPerOpenDoor +
    input.closedDoorCount * soundRules.attenuationPerClosedDoor;
  return Math.max(0, input.sourceStrength - attenuation);
}

/** FNV-1a 文本散列，返回 [0,1)；只用于把外部确定性随机样本展开成稳定的模糊选择。 */
function hashUnit(path: string, index: number, sample: number): number {
  const text = `${path}:${index}:${sample}`;
  let hash = 0x811c9dc5;
  for (let character = 0; character < text.length; character += 1) {
    hash ^= text.charCodeAt(character);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0) / 0x1_0000_0000;
}

/** 模糊内容由 blurSample（世界确定性随机源提供）与字段路径决定，同输入必同结果。 */
export function blurSoundPayload(payload: JsonObject, blurSample: number): JsonObject {
  const maskFraction = 0.25 + 0.5 * blurSample;
  const blur = (value: JsonValue, path: string): JsonValue => {
    if (typeof value === "string") {
      let blurred = "";
      for (let index = 0; index < value.length; index += 1) {
        blurred += hashUnit(path, index, blurSample) < maskFraction ? "…" : value[index];
      }
      return blurred;
    }
    if (Array.isArray(value)) {
      return value.map((entry, index) => blur(entry, `${path}[${index}]`));
    }
    if (typeof value === "object" && value !== null) {
      const objectValue = value as JsonObject;
      const result: Record<string, JsonValue> = {};
      for (const key of Object.keys(objectValue).sort()) {
        result[key] = blur(objectValue[key]!, `${path}.${key}`);
      }
      return result;
    }
    return value;
  };
  return blur(payload, "payload") as JsonObject;
}

export function propagateSound(inputValue: SoundPropagationInput): SoundPropagationResult {
  const input = SoundPropagationInputSchema.parse(inputValue);
  const receivedStrength = calculateReceivedStrength(input);
  if (receivedStrength <= input.soundRules.unclearContentThreshold) {
    return { delivery: "silent", receiverAgentId: input.receiverAgentId };
  }

  const direction = relativeDirection(
    input.sourcePosition,
    input.receiverPosition,
    input.receiverFacing,
  );
  if (receivedStrength >= input.soundRules.fullContentThreshold) {
    return {
      delivery: "delivered",
      receiverAgentId: input.receiverAgentId,
      receivedStrength,
      relativeDirection: direction,
      source: input.source,
      payload: input.payload,
    };
  }
  return {
    delivery: "muffled",
    receiverAgentId: input.receiverAgentId,
    receivedStrength,
    relativeDirection: direction,
    contentClarity: "distance_unclear",
    source: input.source,
    payload: blurSoundPayload(input.payload, input.blurSample),
  };
}

export function createSoundPropagation(): SoundPropagationPort {
  return { propagate: propagateSound };
}
