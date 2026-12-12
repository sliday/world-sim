import { actionIdForGoal, assignableActionIcons, modelActionPrimitives } from "./action-sandbox";
import { canBuild, isBuildBlockedAtStation, nearestProcessingStation } from "./engine";
import type {
  Agent,
  AgentActionDefinition,
  AgentDirective,
  ArtifactSpecification,
  CreativeSessionProposal,
  MaterialKind,
  WorldState,
} from "./types";

const MATERIALS: readonly MaterialKind[] = ["water", "fungus", "mineral", "cellulose", "chitin"];
const ALL_MATERIAL_PAIRS: readonly [MaterialKind, MaterialKind][] = MATERIALS.flatMap(
  (first, firstIndex) =>
    MATERIALS.slice(firstIndex + 1).map((second): [MaterialKind, MaterialKind] => [first, second]),
);

/** Pre-flight decision for whether a directive should invoke text generation. */
export type TextGenerationPlan =
  | { kind: "skip"; reason?: string }
  | { kind: "reuse-build"; specification: ArtifactSpecification }
  | { kind: "build" }
  | { kind: "create" };

/** Input context required to determine whether DeepSeek text generation is worthwhile. */
export interface ITextGenerationGateInput {
  agent: Agent;
  world: WorldState;
  directive: AgentDirective;
  artifactSpecificationsEnabled: boolean;
  skillLibraryEnabled: boolean;
}

/** Input context for building a compact artifact-specification generation request. */
export interface IBuildSpecRequestInput {
  model: string;
  agent: Pick<Agent, "id" | "name" | "inventory">;
  directive: Pick<AgentDirective, "targetMaterial" | "controllerAction">;
  localTerrain: string;
  localMoisture: number;
  localContamination: number;
  knownStations: unknown[];
  visibleArtifacts: unknown[];
  recentMemory: readonly string[];
  communication: boolean;
}

/** Input context for building a compact creative-session generation request. */
export interface ICreativeSessionRequestInput {
  model: string;
  agent: Pick<Agent, "id" | "name" | "inventory" | "curiosity">;
  localTerrain: string;
  actionLibrary: readonly AgentActionDefinition[];
  recentMemory: readonly string[];
  communication: boolean;
}

/** Parsed result returned by `parseBuildSpecReply`. */
export interface IParsedBuildSpecReply {
  note: string;
  speech?: string;
  artifactSpecification: ArtifactSpecification;
}

/** Parsed result returned by `parseCreativeSessionReply`. */
export interface IParsedCreativeSessionReply {
  note: string;
  speech?: string;
  creativeSession: CreativeSessionProposal;
}

/** Input row for World Diary event compaction. */
export interface IDiaryEventInput {
  tick: number;
  kind: string;
  text: string;
}

/** Input bundle for compacting a World Diary evidence payload. */
export interface IDiaryEvidenceInput {
  startTick: number;
  endTick: number;
  eventCounts: Record<string, number>;
  recentEvents: readonly IDiaryEventInput[];
  newActions: Array<{ id: string; name: string; algorithm: string; program: string[] }>;
  before: Record<string, unknown>;
  after: Record<string, unknown>;
  newestArtifacts: Array<{
    id: string;
    generation: number;
    parentId?: string;
    creatorId: string;
    controller: string;
    performance: number;
    uses: number;
  }>;
}

const BUILD_SPEC_SYSTEM_PROMPT =
  "You author concise physical artifact specifications for one embodied agent in a persistent material world. " +
  "The goal, material, and controllerAction are already fixed; write a grounded, distinct name, concrete claimedFunction, " +
  "physical architecture, biological inspiration, and predicted local effects matching the local environment. " +
  "note: max 12 words. speech: one 3-8 word telegraphic observation (never two sentences), or empty string if silent.";

const CREATIVE_SESSION_SYSTEM_PROMPT =
  "You author one genuinely new bounded action for an embodied agent's Creative Session in a persistent material world. " +
  "Choose 2 physical ingredients (prefer underrepresentedPairs over overused pairings) and a 2-4 step program using ONLY " +
  "allowed primitives. CRITICAL: program joined with ':' MUST NOT match any entry in takenPrograms — duplicate programs " +
  "always fail and waste materials. Avoid starting program with avoidStartingWith primitives; explore underused first steps " +
  "and vary program length (explore, inspect, repair, station, gather). " +
  "note: max 12 words. speech: one 3-8 word telegraphic observation (never two sentences), or empty string if silent.";

/** Strict JSON schema for artifact-specification replies (`goal === "build"`). */
export const buildSpecResponseFormat = {
  type: "json_schema",
  json_schema: {
    name: "artifact_spec_reply",
    strict: true,
    schema: {
      type: "object",
      properties: {
        note: { type: "string", maxLength: 120 },
        speech: { type: "string", maxLength: 80 },
        artifactSpecification: {
          type: "object",
          properties: {
            name: { type: "string", minLength: 2, maxLength: 40 },
            claimedFunction: { type: "string", minLength: 8, maxLength: 140 },
            architecture: { type: "string", minLength: 8, maxLength: 140 },
            bioInspiration: { type: "string", minLength: 3, maxLength: 100 },
            predictedEffects: { type: "string", minLength: 8, maxLength: 140 },
          },
          required: [
            "name",
            "claimedFunction",
            "architecture",
            "bioInspiration",
            "predictedEffects",
          ],
          additionalProperties: false,
        },
      },
      required: ["note", "speech", "artifactSpecification"],
      additionalProperties: false,
    },
  },
} as const;

/** Strict JSON schema for creative-session replies (`goal === "create"`). */
export const creativeSessionResponseFormat = {
  type: "json_schema",
  json_schema: {
    name: "creative_session_reply",
    strict: true,
    schema: {
      type: "object",
      properties: {
        note: { type: "string", maxLength: 120 },
        speech: { type: "string", maxLength: 80 },
        creativeSession: {
          type: "object",
          properties: {
            name: { type: "string", minLength: 2, maxLength: 32 },
            icon: { type: "string", enum: assignableActionIcons },
            algorithm: { type: "string", minLength: 12, maxLength: 180 },
            program: {
              type: "array",
              items: { type: "string", enum: modelActionPrimitives },
              minItems: 2,
              maxItems: 4,
            },
            ingredients: {
              type: "array",
              items: {
                type: "string",
                enum: ["water", "fungus", "mineral", "cellulose", "chitin"],
              },
              minItems: 2,
              maxItems: 2,
            },
            purpose: { type: "string", minLength: 8, maxLength: 120 },
          },
          required: ["name", "icon", "algorithm", "program", "ingredients", "purpose"],
          additionalProperties: false,
        },
      },
      required: ["note", "speech", "creativeSession"],
      additionalProperties: false,
    },
  },
} as const;

function isMaterial(value: unknown): value is MaterialKind {
  return typeof value === "string" && MATERIALS.includes(value as MaterialKind);
}

/**
 * Validates that an artifact specification contains every required non-empty text field.
 */
export function isArtifactSpecificationShape(value: unknown): value is ArtifactSpecification {
  if (!value || typeof value !== "object") return false;
  const spec = value as Partial<ArtifactSpecification>;
  return (
    typeof spec.name === "string" &&
    spec.name.trim().length >= 2 &&
    typeof spec.claimedFunction === "string" &&
    spec.claimedFunction.trim().length >= 8 &&
    typeof spec.architecture === "string" &&
    spec.architecture.trim().length >= 8 &&
    typeof spec.bioInspiration === "string" &&
    spec.bioInspiration.trim().length >= 3 &&
    typeof spec.predictedEffects === "string" &&
    spec.predictedEffects.trim().length >= 8
  );
}

/**
 * Validates that a creative-session proposal uses bounded primitives, valid icons, and two materials.
 */
export function isCreativeSessionShape(value: unknown): value is CreativeSessionProposal {
  if (!value || typeof value !== "object") return false;
  const session = value as Partial<CreativeSessionProposal>;
  return (
    typeof session.name === "string" &&
    session.name.trim().length >= 2 &&
    session.name.trim().length <= 32 &&
    typeof session.algorithm === "string" &&
    session.algorithm.trim().length >= 12 &&
    session.algorithm.trim().length <= 180 &&
    assignableActionIcons.includes(session.icon as (typeof assignableActionIcons)[number]) &&
    Array.isArray(session.program) &&
    session.program.length >= 2 &&
    session.program.length <= 4 &&
    session.program.every((step) =>
      modelActionPrimitives.includes(step as (typeof modelActionPrimitives)[number]),
    ) &&
    Array.isArray(session.ingredients) &&
    session.ingredients.length === 2 &&
    session.ingredients.every(isMaterial) &&
    typeof session.purpose === "string" &&
    session.purpose.trim().length >= 8 &&
    session.purpose.length <= 120
  );
}

/**
 * Determines whether a Clef-chosen directive warrants a paid text-generation call,
 * can reuse an already-authored unspent build specification, or should skip generation
 * because the physical simulator cannot consume the generated text this macroturn.
 */
export function planDirectiveTextGeneration(input: ITextGenerationGateInput): TextGenerationPlan {
  const { agent, world, directive, artifactSpecificationsEnabled, skillLibraryEnabled } = input;
  if (directive.goal === "create") {
    if (agent.craftingTarget || !skillLibraryEnabled) return { kind: "skip" };
    return { kind: "create" };
  }
  if (directive.goal !== "build") return { kind: "skip" };
  if (!artifactSpecificationsEnabled) return { kind: "skip" };

  const chosenActionId = directive.actionId ?? actionIdForGoal("build");
  const chosenAction = world.actionLibrary.find(
    (action) => action.id === chosenActionId && agent.knownActionIds.includes(action.id),
  );
  const effectiveProgram = chosenAction?.program?.includes("build-local")
    ? chosenAction.program
    : (world.actionLibrary.find((action) => action.id === "fabricate")?.program ?? []);
  const buildMaterial = canBuild(agent);
  if (!buildMaterial) {
    // Built-in `fabricate` has no `gather-local`, so an agent without build-ready matter cannot
    // construct anything during this macroturn unless its chosen learned skill also gathers.
    if (!effectiveProgram.includes("gather-local"))
      return { kind: "skip", reason: "insufficient build material" };
  } else {
    const station = nearestProcessingStation(agent, world, buildMaterial);
    if (station && isBuildBlockedAtStation(agent, world, station.id))
      return { kind: "skip", reason: "station blocked by unadopted artifact" };
  }

  // Reuse an unspent specification if the agent is continuing the same build across macroturns
  // without having constructed an artifact since that directive was committed.
  const prior = agent.directive;
  const specAlreadyBuilt =
    world.artifacts.some(
      (artifact) => artifact.creatorId === agent.id && artifact.builtAt >= agent.lastDecisionTick,
    ) ||
    world.fossils.artifacts.some(
      (fossil) => fossil.creatorId === agent.id && fossil.builtAt >= agent.lastDecisionTick,
    );
  if (
    !specAlreadyBuilt &&
    prior.goal === "build" &&
    prior.artifactSpecification &&
    prior.targetMaterial === directive.targetMaterial &&
    prior.controllerAction === directive.controllerAction
  ) {
    return { kind: "reuse-build", specification: prior.artifactSpecification };
  }
  return { kind: "build" };
}

/**
 * Builds the compact, prompt-cache-friendly OpenRouter request body for `goal === "build"`.
 */
export function buildArtifactSpecRequestBody(
  input: IBuildSpecRequestInput,
): Record<string, unknown> {
  const payload = {
    agent: input.agent.name,
    material: input.directive.targetMaterial,
    controllerAction: input.directive.controllerAction,
    localTerrain: input.localTerrain,
    localMoisture: input.localMoisture,
    localContamination: input.localContamination,
    inventory: input.agent.inventory,
    ...(input.knownStations.length > 0 ? { stations: input.knownStations } : {}),
    ...(input.visibleArtifacts.length > 0 ? { nearbyArtifacts: input.visibleArtifacts } : {}),
    ...(input.recentMemory.length > 0 ? { recentMemory: input.recentMemory.slice(-2) } : {}),
    communication: input.communication,
  };
  return {
    model: input.model,
    reasoning: { effort: "none" },
    session_id: "stigmergy-build",
    messages: [
      { role: "system", content: BUILD_SPEC_SYSTEM_PROMPT },
      { role: "user", content: JSON.stringify(payload) },
    ],
    response_format: buildSpecResponseFormat,
    provider: { require_parameters: true },
    max_tokens: 320,
    temperature: 0.72,
  };
}

/**
 * Computes the material pairs with the fewest existing recipes in the action library so
 * creative sessions avoid collapsing into single-material monocultures.
 */
export function underrepresentedMaterialPairs(
  actionLibrary: readonly AgentActionDefinition[],
  limit = 6,
): string[] {
  const counts = new Map<string, number>();
  for (const pair of ALL_MATERIAL_PAIRS) counts.set([...pair].sort().join("+"), 0);
  for (const action of actionLibrary) {
    if (!action.recipe) continue;
    const key = [...action.recipe].sort().join("+");
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return [...counts.entries()]
    .sort((a, b) => a[1] - b[1] || a[0].localeCompare(b[0]))
    .slice(0, limit)
    .map(([pair, count]) => `${pair} (${count})`);
}

/**
 * Extracts every existing model-primitive program signature from the action library
 * so creative generation avoids proposing already-registered duplicate programs.
 */
export function takenProgramSignatures(actionLibrary: readonly AgentActionDefinition[]): string[] {
  const allowed = new Set<string>(modelActionPrimitives);
  return [
    ...new Set(
      actionLibrary
        .filter((action) => action.program.every((step) => allowed.has(step)))
        .map((action) => action.program.join(":")),
    ),
  ];
}

/**
 * Summarizes the top overused first-step primitives across existing model-primitive
 * actions so creative sessions diversify away from saturated prefixes.
 */
export function overusedFirstSteps(
  actionLibrary: readonly AgentActionDefinition[],
  limit = 3,
): string[] {
  const allowed = new Set<string>(modelActionPrimitives);
  const counts = new Map<string, number>();
  for (const action of actionLibrary) {
    const first = action.program[0];
    if (!first || !allowed.has(first) || !action.program.every((step) => allowed.has(step)))
      continue;
    counts.set(first, (counts.get(first) ?? 0) + 1);
  }
  return [...counts.entries()]
    .filter(([, count]) => count >= 2)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, limit)
    .map(([step, count]) => `${step} (${count})`);
}

/**
 * Counts active creative sessions and how many of their proposed programs already duplicate
 * a living action signature in `actionLibrary` (observer-only live telemetry).
 */
export function creativeDuplicateStats(
  agents: readonly Pick<Agent, "craftingTarget">[],
  actionLibrary: readonly AgentActionDefinition[],
): { active: number; duplicatePrograms: number } {
  const taken = new Set(takenProgramSignatures(actionLibrary));
  let active = 0;
  let duplicatePrograms = 0;
  for (const agent of agents) {
    const target = agent.craftingTarget;
    if (target?.mode !== "creative") continue;
    active += 1;
    const signature = target.proposal?.program?.join(":");
    if (signature && taken.has(signature)) duplicatePrograms += 1;
  }
  return { active, duplicatePrograms };
}

/**
 * Builds the compact, prompt-cache-friendly OpenRouter request body for `goal === "create"`.
 */
export function buildCreativeSessionRequestBody(
  input: ICreativeSessionRequestInput,
): Record<string, unknown> {
  const avoidStartingWith = overusedFirstSteps(input.actionLibrary);
  const payload = {
    agent: input.agent.name,
    localTerrain: input.localTerrain,
    curiosity: Number(input.agent.curiosity.toFixed(2)),
    inventory: Object.fromEntries(
      Object.entries(input.agent.inventory).map(([key, value]) => [key, Number(value.toFixed(1))]),
    ),
    underrepresentedPairs: underrepresentedMaterialPairs(input.actionLibrary),
    ...(avoidStartingWith.length > 0 ? { avoidStartingWith } : {}),
    takenPrograms: takenProgramSignatures(input.actionLibrary),
    ...(input.recentMemory.length > 0 ? { recentMemory: input.recentMemory.slice(-2) } : {}),
    communication: input.communication,
  };
  return {
    model: input.model,
    reasoning: { effort: "none" },
    session_id: "stigmergy-create",
    messages: [
      { role: "system", content: CREATIVE_SESSION_SYSTEM_PROMPT },
      { role: "user", content: JSON.stringify(payload) },
    ],
    response_format: creativeSessionResponseFormat,
    provider: { require_parameters: true },
    max_tokens: 380,
    temperature: 0.78,
  };
}

/**
 * Parses and validates a build-specification JSON reply, returning either the validated payload
 * or the exact list of failing field names for live diagnostics.
 */
export function parseBuildSpecReply(
  content: string,
  communication: boolean,
): { ok: true; value: IParsedBuildSpecReply } | { ok: false; error: string } {
  let parsed: { note?: unknown; speech?: unknown; artifactSpecification?: unknown };
  try {
    parsed = JSON.parse(content) as typeof parsed;
  } catch {
    return { ok: false, error: "OpenRouter build reply was not valid JSON" };
  }
  const failedFields = Object.entries({
    note: typeof parsed.note !== "string",
    speech: typeof parsed.speech !== "string",
    artifactSpecification: !isArtifactSpecificationShape(parsed.artifactSpecification),
  })
    .filter(([, failed]) => failed)
    .map(([field]) => field);
  if (failedFields.length > 0) {
    return {
      ok: false,
      error: `OpenRouter build reply failed local schema validation: ${failedFields.join(", ")}`,
    };
  }
  const speech = String(parsed.speech).trim().slice(0, 80);
  return {
    ok: true,
    value: {
      note: String(parsed.note).slice(0, 120),
      ...(communication && speech ? { speech } : {}),
      artifactSpecification: parsed.artifactSpecification as ArtifactSpecification,
    },
  };
}

/**
 * Parses and validates a creative-session JSON reply, returning either the validated payload
 * or the exact list of failing field names for live diagnostics.
 */
export function parseCreativeSessionReply(
  content: string,
  communication: boolean,
): { ok: true; value: IParsedCreativeSessionReply } | { ok: false; error: string } {
  let parsed: { note?: unknown; speech?: unknown; creativeSession?: unknown };
  try {
    parsed = JSON.parse(content) as typeof parsed;
  } catch {
    return { ok: false, error: "OpenRouter creative reply was not valid JSON" };
  }
  const failedFields = Object.entries({
    note: typeof parsed.note !== "string",
    speech: typeof parsed.speech !== "string",
    creativeSession: !isCreativeSessionShape(parsed.creativeSession),
  })
    .filter(([, failed]) => failed)
    .map(([field]) => field);
  if (failedFields.length > 0) {
    return {
      ok: false,
      error: `OpenRouter creative reply failed local schema validation: ${failedFields.join(", ")}`,
    };
  }
  const speech = String(parsed.speech).trim().slice(0, 80);
  return {
    ok: true,
    value: {
      note: String(parsed.note).slice(0, 120),
      ...(communication && speech ? { speech } : {}),
      creativeSession: parsed.creativeSession as CreativeSessionProposal,
    },
  };
}

function slimDiaryBaseline(baseline: Record<string, unknown>): Record<string, unknown> {
  const { actionIds, ...rest } = baseline;
  return {
    ...rest,
    ...(Array.isArray(actionIds) ? { actionCount: actionIds.length } : {}),
  };
}

function isRoutineDiaryEvent(event: IDiaryEventInput): boolean {
  if (event.kind === "discovery" && /mapped a rich \w+ seam/iu.test(event.text)) return true;
  if (event.kind === "decision" && !/refined its harness/iu.test(event.text)) return true;
  return false;
}

/**
 * Compacts a World Diary interval's raw evidence by stripping redundant action-ID lists
 * and prioritizing non-routine milestones over repetitive discovery/decision lines.
 */
export function compactWorldDiaryEvidence(input: IDiaryEvidenceInput): Record<string, unknown> {
  const notable = input.recentEvents.filter((event) => !isRoutineDiaryEvent(event));
  const routine = input.recentEvents.filter(isRoutineDiaryEvent);
  const selected = [...notable.slice(-26), ...routine.slice(-4)]
    .sort((a, b) => a.tick - b.tick)
    .slice(-30)
    .map((event) => {
      const text = event.text.replace(/\s+/g, " ").trim();
      return `T${event.tick} [${event.kind}] ${text.length > 140 ? `${text.slice(0, 139)}…` : text}`;
    });
  return {
    interval: { startTick: input.startTick, endTick: input.endTick },
    eventCounts: input.eventCounts,
    notableEvents: selected,
    newActions: input.newActions.map(({ name, algorithm, program }) => ({
      name,
      algorithm: algorithm.slice(0, 120),
      program,
    })),
    before: slimDiaryBaseline(input.before),
    after: slimDiaryBaseline(input.after),
    newestArtifacts: input.newestArtifacts.slice(-8),
  };
}
