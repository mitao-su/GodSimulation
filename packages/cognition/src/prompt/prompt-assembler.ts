import type { AgentDefinition, PromptSectionPlacement } from "@god-sim/plugin-sdk";
import {
  compareStableIds,
  DecisionPromptInputSchema,
  ModelDecisionRequestSchema,
  type DecisionPromptInput,
  type ModelDecisionRequest,
} from "@god-sim/protocol";

import { selectRelevantMemories } from "../memory/relevant-memory-selector";
import {
  assertPromptSectionFits,
  type PromptSection,
} from "./prompt-budget";

const PLACEMENTS = new Set<PromptSectionPlacement>([
  "persona",
  "body_state",
  "active_tasks",
  "memory",
  "perception",
  "decision_reason",
]);

type ContributorSections = ReadonlyMap<PromptSectionPlacement, readonly string[]>;

function renderContributors(definition: AgentDefinition): ContributorSections {
  const sections = new Map<PromptSectionPlacement, string[]>();
  for (const contributor of [...(definition.promptContributors ?? [])].sort((left, right) =>
    compareStableIds(left.id, right.id),
  )) {
    if (!PLACEMENTS.has(contributor.placement)) {
      throw new Error(`Prompt contributor ${contributor.id} has invalid placement`);
    }
    if (!Number.isInteger(contributor.maxCharacters) || contributor.maxCharacters <= 0) {
      throw new Error(`Prompt contributor ${contributor.id} has invalid character limit`);
    }
    const content = contributor.render();
    if (content.length > contributor.maxCharacters) {
      throw new Error(`Prompt contributor ${contributor.id} exceeds its character limit`);
    }
    const existing = sections.get(contributor.placement) ?? [];
    existing.push(content);
    sections.set(contributor.placement, existing);
  }
  return sections;
}

function section(
  heading: string,
  key: PromptSection,
  body: string,
  additions: readonly string[] = [],
): string {
  const content = additions.length === 0 ? body : `${body}\n${additions.join("\n")}`;
  return assertPromptSectionFits(key, `${heading}\n${content}`);
}

export function assembleDecisionRequest(
  inputValue: DecisionPromptInput,
  agentDefinition: AgentDefinition,
): ModelDecisionRequest {
  const input = DecisionPromptInputSchema.parse(inputValue);
  if (agentDefinition.id.length === 0 || agentDefinition.displayName.length === 0) {
    throw new Error("Agent definition is incomplete");
  }
  const additions = renderContributors(agentDefinition);
  const coreRules = section(
    "[CORE RULES]",
    "core_rules",
    [
      "Return one decision for HEAD and one decision for BODY.",
      "For each track, either continue its current task, clear it with the stable empty_task branch, or replace it with a direct operation reference. Use core.think for HEAD idle and core.wait for BODY idle when an explicit idle operation is appropriate.",
      "Do not invent dynamic task options. Query a host definition with the character's HEAD read operation when you need an operation manual.",
      "An empty_task never creates an operation call; operation choices must use the operation's declared arguments.",
      "Use only the character's listed sensations, memories, perception, and active tasks.",
      "Do not invent hidden world facts or execution steps; the program handles movement and interaction.",
      "Return only the required JSON object.",
    ].join("\n"),
  );
  const persona = section(
    "[PERSONA]",
    "persona",
    JSON.stringify(
      {
        name: agentDefinition.displayName,
        background: agentDefinition.persona.background,
        personality: agentDefinition.persona.personality,
        values: agentDefinition.persona.values,
        language: agentDefinition.persona.language,
        thinkingStyle: agentDefinition.persona.thinkingStyle,
      },
      null,
      2,
    ),
    additions.get("persona"),
  );
  const bodyState = section(
    "[BODY STATE]",
    "body_state",
    JSON.stringify(input.bodySensations, null, 2),
    additions.get("body_state"),
  );
  const activeTasks = section(
    "[ACTIVE TASKS]",
    "active_tasks",
    JSON.stringify(input.activeTasks, null, 2),
    additions.get("active_tasks"),
  );
  const operationResults = section(
    "[OPERATION RESULTS]",
    "operation_results",
    JSON.stringify(input.operationResults, null, 2),
  );
  const memories = section(
    "[RELEVANT MEMORIES]",
    "memory",
    JSON.stringify(selectRelevantMemories(input), null, 2),
    additions.get("memory"),
  );
  const perception = section(
    "[CURRENT PERCEPTION]",
    "perception",
    JSON.stringify(input.perception, null, 2),
    additions.get("perception"),
  );
  const reason = section(
    "[DECISION REASON]",
    "decision_reason",
    JSON.stringify(input.decisionReason, null, 2),
    additions.get("decision_reason"),
  );
  const responseFormat = section(
    "[RESPONSE FORMAT]",
    "response_format",
    '{"schemaVersion":3,"head":{"kind":"continue"},"body":{"kind":"replace","task":{"kind":"operation","operationId":"<operation ID>","hostEntityId":"<optional host instance>","arguments":{}}},"reason":"<brief reason>"}',
  );

  return ModelDecisionRequestSchema.parse({
    requestId: input.requestId,
    agentId: input.agentId,
    worldId: input.worldId,
    worldVersion: input.worldVersion,
    decisionCycleId: input.decisionCycleId,
    schemaVersion: input.schemaVersion,
    pluginLockHash: input.pluginLockHash,
    ...(input.retryOfRequestId === undefined
      ? {}
      : { retryOfRequestId: input.retryOfRequestId }),
    decisionReason: input.decisionReason,
    messages: [
      { role: "system", content: `${coreRules}\n\n${persona}` },
      {
        role: "user",
        content: [
          bodyState,
          activeTasks,
          operationResults,
          memories,
          perception,
          reason,
          responseFormat,
        ].join("\n\n"),
      },
    ],
  });
}
