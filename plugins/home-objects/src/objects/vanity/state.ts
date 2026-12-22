import { z } from "zod";

import { AgentIdSchema } from "@god-sim/protocol";

export interface VanityState {
  readonly occupiedBy: string | null;
}

export const VanityStateSchema: z.ZodType<VanityState> = z
  .object({ occupiedBy: AgentIdSchema.nullable() })
  .strict();
