import type { AgentHarness } from "./harness-types";

export const WORLD_WIDTH = 96;
export const WORLD_HEIGHT = 72;
export const AGENT_COUNT = 100;

export const terrainKinds = [
  "deep-water",
  "tidal",
  "plain",
  "fungus",
  "mineral",
  "cellulose",
  "chitin",
] as const;

export type TerrainKind = (typeof terrainKinds)[number];
export type MaterialKind = "water" | "fungus" | "mineral" | "cellulose" | "chitin";
export type InteractionCondition = "full-culture" | "no-communication" | "no-explicit-culture";
export type AgentMode =
  | "surveying"
  | "harvesting"
  | "fabricating"
  | "maintaining"
  | "forking"
  | "crafting"
  | "creating";
export type ControllerAction = "collect-water" | "remediate" | "heal" | "grow" | "signal";
export type AgentGoal =
  | "explore"
  | "gather"
  | "build"
  | "inspect"
  | "maintain"
  | "craft"
  | "create";
export type ActionPrimitive =
  | "scan-local"
  | "roam"
  | "gather-local"
  | "seek-resource"
  | "build-local"
  | "seek-station"
  | "inspect-local"
  | "repair-local"
  | "seek-artifact"
  | "craft-local"
  | "mix-local"
  | "seek-crafting-material";

export interface Vec2 {
  x: number;
  y: number;
}

export interface Tile {
  // Fixed when the terrain is generated; the engine indexes tiles by kind.
  readonly terrain: TerrainKind;
  richness: number;
  moisture: number;
  contamination: number;
}

export interface Inventory {
  water: number;
  fungus: number;
  mineral: number;
  cellulose: number;
  chitin: number;
}

export interface Controller {
  sensor: "moisture" | "contamination" | "health" | "nutrients";
  threshold: number;
  action: ControllerAction;
  revision: number;
}

export interface AgentDirective {
  goal: AgentGoal;
  targetMaterial: MaterialKind;
  controllerAction: ControllerAction;
  note: string;
  source: "instinct" | "openrouter";
  model?: string;
  actionId?: string;
  icon?: string;
  actionProposal?: AgentActionProposal;
  craftActionId?: string;
  creativeSession?: CreativeSessionProposal;
  artifactSpecification?: ArtifactSpecification;
  speech?: string;
  holdMacroturns?: 1 | 2 | 4 | 8;
}

export interface ArtifactSpecification {
  name: string;
  claimedFunction: string;
  architecture: string;
  bioInspiration: string;
  predictedEffects: string;
}

export interface HeardMessage {
  tick: number;
  fromId: string;
  text: string;
}

export interface AgentMessage extends HeardMessage {
  id: string;
  toId: string;
  deliverAtTick?: number;
  deliveredTick?: number;
}

export interface AgentActionProposal {
  name: string;
  icon: string;
  algorithm: string;
  program: ActionPrimitive[];
}

export interface CreativeSessionProposal extends AgentActionProposal {
  ingredients: [MaterialKind, MaterialKind];
  purpose: string;
}

export interface AgentActionDefinition extends AgentActionProposal {
  id: string;
  authorId: string;
  createdTick: number;
  uses: number;
  recipe?: [MaterialKind, MaterialKind];
  forgottenBy?: string[];
}

export interface CraftingTarget {
  mode: "craft" | "creative";
  actionId?: string;
  actionName: string;
  ingredients: [MaterialKind, MaterialKind];
  purpose: string;
  proposal?: AgentActionProposal;
  startedTick: number;
}

export interface AgentDocuments {
  soulMd: string;
  memoryMd: string;
  userMd: string;
}

export interface AgentScript {
  revision: number;
  updatedTick: number;
  actionId: string;
  icon: string;
  program: ActionPrimitive[];
  rationale: string;
  lastResult: string;
}

export interface AgentTrajectory {
  pathLength: number;
  regionsVisited: string[];
  artifactContactTicks: number;
  artifactContactRadius: number;
  observedTicks: number;
}

export interface Agent {
  id: string;
  name: string;
  x: number;
  y: number;
  energy: number;
  mode: AgentMode;
  inventory: Inventory;
  discoveries: number;
  artifactsTouched: number;
  builds: number;
  crafts: number;
  curiosity: number;
  lastCreativeTick: number;
  craftingTarget?: CraftingTarget;
  materialPurposes: Partial<Record<MaterialKind, string>>;
  forkedProgramId?: string;
  directive: AgentDirective;
  lastDecisionTick: number;
  decisionPhase: number;
  nextDecisionTick: number;
  /** Decision tick of the latest early wake-up; the next one waits a full macroturn. */
  lastWakeTick?: number;
  scriptCursor: number;
  failedPrimitiveStreak?: number;
  trail: Vec2[];
  trajectory: AgentTrajectory;
  color: number;
  icon: string;
  documents: AgentDocuments;
  script: AgentScript;
  knownActionIds: string[];
  skillLastUsedTick: Record<string, number>;
  lastSpeech?: string;
  heardMessages: HeardMessage[];
  /** Harness² execution harness adopted in the agent's latest round; undefined means H0. */
  harness?: AgentHarness;
}

export interface Artifact {
  id: string;
  name: string;
  x: number;
  y: number;
  material: MaterialKind;
  health: number;
  performance: number;
  generation: number;
  parentId?: string;
  creatorId: string;
  authors: string[];
  contributors: string[];
  adopters: string[];
  controller: Controller;
  stationId?: string;
  process?: Station["kind"];
  specification?: ArtifactSpecification;
  validation?: {
    testedMaterial: boolean;
    completeSpecification: boolean;
    installedAgentController: boolean;
    performanceThreshold: boolean;
    processProvenance: boolean;
    behaviorallyNovel: boolean;
    serviceObserved: boolean;
  };
  serviceInspectedBy?: string[];
  serviceInspectionTick?: number;
  lastService?: number;
  serviceEma?: number;
  serviceIntegral?: number;
  serviceObservedTicks?: number;
  serviceTrackingStartedTick?: number;
  storedWater?: number;
  reserve?: number;
  flux?: {
    waterCollected: number;
    contaminationRemoved: number;
    reserveConsumed: number;
    maintenanceInput: number;
  };
  fluxTrackingStartedTick?: number;
  builtAt: number;
  lastTouchedTick?: number;
  uses: number;
  validated: boolean;
}

export interface Station {
  id: string;
  x: number;
  y: number;
  kind: "wash" | "grind" | "weave" | "foundry" | "assay";
}

export interface WorldEvent {
  id: string;
  tick: number;
  kind:
    | "discovery"
    | "build"
    | "fork"
    | "repair"
    | "failure"
    | "decision"
    | "craft"
    | "creative"
    | "prune";
  text: string;
  x: number;
  y: number;
}

export interface SkillFossil {
  id: string;
  name: string;
  icon: string;
  authorId: string;
  recipe?: [MaterialKind, MaterialKind];
  program: ActionPrimitive[];
  createdTick: number;
  extinctTick: number;
  uses: number;
  knowerIds: string[];
}

export interface ArtifactFossil {
  id: string;
  name: string;
  material: MaterialKind;
  creatorId: string;
  authors: string[];
  contributors: string[];
  adopters: string[];
  serviceInspectedBy: string[];
  parentId?: string;
  generation: number;
  controllerAction: ControllerAction;
  process?: Station["kind"];
  validated: boolean;
  uses: number;
  builtAt: number;
  lastTouchedTick: number;
  removedTick: number;
  reason: "decay" | "capacity";
}

export interface FossilRecord {
  extinctSkills: number;
  removedArtifacts: number;
  skills: SkillFossil[];
  artifacts: ArtifactFossil[];
}

export interface WorldDiaryEntry {
  id: number;
  startTick: number;
  endTick: number;
  lines: string[];
  model?: string;
  createdAt: number;
}

/** All-time agent-ticks per tile and activity, row-major over the planet, since `startedTick`. */
export interface OccupancyLedger {
  startedTick: number;
  modes: Record<AgentMode, number[]>;
}

/** Wire form of the ledger: one base64 byte per tile, `dominantMode << 5 | log-scaled level`. */
export interface OccupancyHeat {
  startedTick: number;
  peak: number;
  tiles: string;
}

/** Wall-clock length of each world tick from `fromTick` until the next epoch begins. */
export interface TickEpoch {
  fromTick: number;
  msPerTick: number;
}

export interface WorldMetrics {
  activeAgents: number;
  artifacts: number;
  bestArtifactPerformance: number;
  discoveryFrontierPerformance: number;
  discoveryFrontierAuc: number;
  validatedInventions: number;
  forkDepth: number;
  artifactCenteredFraction: number;
  portfolioResilience: number;
  physicalReuseFraction: number;
  openRouterCalls: number;
  openRouterCost: number;
  meanPathLength: number;
  meanRegionsVisited: number;
  artifactContactRate: number;
  spatialEntropy: number;
  operationalWaterCollected: number;
  operationalContaminationRemoved: number;
  operationalReserveConsumed: number;
  maintenanceMaterialInput: number;
}

export interface WorldState {
  version: 11;
  interactionCondition: InteractionCondition;
  targetAgentCount: number;
  seed: number;
  rngState: number;
  tick: number;
  lastAdvancedAt: number;
  tickEpochs: TickEpoch[];
  terrain: Tile[];
  agents: Agent[];
  artifacts: Artifact[];
  discoveryFrontierPerformance: number;
  discoveryFrontierArea: number;
  discoveryFrontierTrackedTicks: number;
  stations: Station[];
  events: WorldEvent[];
  occupancy: OccupancyLedger;
  actionLibrary: AgentActionDefinition[];
  fossils: FossilRecord;
  messages: AgentMessage[];
  metrics: WorldMetrics;
  llm: {
    callsToday: number;
    callDay: string;
    totalCalls: number;
    totalCost: number;
    lastModel?: string;
    lastError?: string;
    decisionBlockedUntil?: number;
    /** The Clef decision model the current decision cooldown applies to. */
    decisionModel?: string;
    generationBlockedUntil?: number;
    /** The text model the current generation cooldown applies to. */
    generationModel?: string;
    holdWakeUps: number;
    holdSkipsScheduled: number;
  };
}

export interface PublicWorldSnapshot extends Omit<WorldState, "occupancy"> {
  heat: OccupancyHeat;
  diary: WorldDiaryEntry[];
  engine: {
    mode: "deterministic" | "openrouter-assisted";
    model: string;
    nullclawPolicy: boolean;
    sandbox: "nullclaw-wasm-dsl";
  };
}
