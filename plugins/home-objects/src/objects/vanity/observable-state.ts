import type {
  ObservableObjectState,
  ObservationContext,
} from "@god-sim/plugin-sdk";

import type { VanityState } from "./state";

export function observeVanity(
  state: Readonly<VanityState>,
  context: ObservationContext,
): ObservableObjectState {
  const summary =
    state.occupiedBy === null ? "Available vanity" : `Vanity used by ${state.occupiedBy}`;
  const available =
    state.occupiedBy === null || state.occupiedBy === context.observerAgentId;
  return {
    status: state.occupiedBy === null ? "available" : "occupied",
    summary,
    details: { occupiedBy: state.occupiedBy },
    interactionAvailability: available
      ? [{ interactionId: "apply_makeup", available: true }]
      : [
          {
            interactionId: "apply_makeup",
            available: false,
            reasonCode: "occupied",
            summary,
          },
        ],
  };
}
