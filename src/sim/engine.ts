import { hashNoise, Rng, toroidalField } from "./rng";
import { generateAgentName } from "./names";
import { LEGACY_MS_PER_TICK } from "./tick-age";
import {
  actionIdForGoal,
  assignableActionIcons,
  baseActionLibrary,
  initialDocuments,
  initialScript,
  normalizeActionLibrary,
  registerAction,
  updateAgentScript,
  validateActionProposal,
} from "./action-sandbox";
import { emptyOccupancy, encodeOccupancyHeat, ensureOccupancy } from "./occupancy";
import {
  emptyFossilRecord,
  ensurePruningState,
  fossilizeArtifact,
  isFossilSkill,
  PRUNE_INTERVAL_TICKS,
  pruneWorld,
  retireEvictedSkills,
  touchSkill,
} from "./pruning";
import {
  AGENT_COUNT,
  WORLD_HEIGHT,
  WORLD_WIDTH,
  type ActionPrimitive,
  type Agent,
  type AgentDirective,
  type AgentGoal,
  type Artifact,
  type ArtifactSpecification,
  type Controller,
  type ControllerAction,
  type CraftingTarget,
  type Inventory,
  type InteractionCondition,
  type MaterialKind,
  type PublicWorldSnapshot,
  type Station,
  type TerrainKind,
  type Tile,
  type Vec2,
  type WorldEvent,
  type WorldMetrics,
  type WorldState,
} from "./types";

const materials: readonly MaterialKind[] = ["water", "fungus", "mineral", "cellulose", "chitin"];
const controllerActions: readonly ControllerAction[] = [
  "collect-water",
  "remediate",
  "heal",
  "grow",
  "signal",
];
const goals: readonly AgentGoal[] = [
  "explore",
  "gather",
  "build",
  "inspect",
  "maintain",
  "craft",
  "create",
];
const holdMacroturnOptions: readonly number[] = [1, 2, 4, 8];
export interface InteractionMechanisms {
  communication: boolean;
  programInheritance: boolean;
  skillLibrary: boolean;
  artifactSpecifications: boolean;
}

export function mechanismsForCondition(condition: InteractionCondition): InteractionMechanisms {
  if (condition === "no-explicit-culture")
    return {
      communication: false,
      programInheritance: false,
      skillLibrary: false,
      artifactSpecifications: false,
    };
  if (condition === "no-communication")
    return {
      communication: false,
      programInheritance: true,
      skillLibrary: false,
      artifactSpecifications: true,
    };
  return {
    communication: true,
    programInheritance: true,
    skillLibrary: true,
    artifactSpecifications: true,
  };
}
export const ARTIFACT_CONTACT_RADIUS = 3;
// One-second ticks keep the 10-minute macroturn, so holds and model spend keep their wall-clock length.
export const MODEL_MACROTURN_INTERVAL_TICKS = 600;
// Every 10 ticks an agent may reassess, but only once its hold ends or a wake condition fires.
export const DECISION_CHECK_INTERVAL_TICKS = 10;
export const CREATIVE_SESSION_COOLDOWN_TICKS = 600;
export const CREATIVE_CURIOSITY_THRESHOLD = 0.68;
const CURIOSITY_PER_TICK = 1 / 3_600;
const CRAFT_INGREDIENT_COST = 2;
const CARRIED_WATER_SIP = 0.02;
const CARRIED_WATER_ENERGY = 0.32;
const TIDAL_REFILL_RATE = 0.002;
const PROCESSING_RADIUS_SQUARED = 2;
const ARTIFACT_STORAGE_CAPACITY = 2;
const INITIAL_ARTIFACT_RESERVE = 1.5;
const MAX_ARTIFACT_ACTUATION = 0.018;
const SERVICE_EMA_ALPHA = 0.08;
const HOLD_WAKE_ENERGY = 0.55;
const HOLD_WAKE_WATER = 1.5;
const processingStationForMaterial: Record<MaterialKind, Station["kind"]> = {
  water: "wash",
  fungus: "assay",
  mineral: "foundry",
  cellulose: "weave",
  chitin: "grind",
};
const emptyInventory = (): Inventory => ({
  water: 0,
  fungus: 0,
  mineral: 0,
  cellulose: 0,
  chitin: 0,
});

const materialForTerrain: Partial<Record<TerrainKind, MaterialKind>> = {
  tidal: "water",
  fungus: "fungus",
  mineral: "mineral",
  cellulose: "cellulose",
  chitin: "chitin",
};

const artifactWords: Record<MaterialKind, readonly [string, string, string]> = {
  water: ["Tidal", "Moisture", "Spring"],
  fungus: ["Mycelial", "Hyphae", "Spore"],
  mineral: ["Basalt", "Mineral", "Catalyst"],
  cellulose: ["Cellulose", "Fiber", "Trellis"],
  chitin: ["Chitin", "Cuticle", "Shell"],
};

const formWords = [
  "Veil",
  "Lattice",
  "Scaffold",
  "Panel",
  "Membrane",
  "Exchange",
  "Array",
] as const;

function wrap(value: number, size: number): number {
  return ((value % size) + size) % size;
}

function tileIndex(x: number, y: number): number {
  return wrap(y, WORLD_HEIGHT) * WORLD_WIDTH + wrap(x, WORLD_WIDTH);
}

function tileAt(state: WorldState, x: number, y: number): Tile {
  const tile = state.terrain[tileIndex(x, y)];
  if (!tile) throw new Error("World tile missing");
  return tile;
}

function distanceSquared(a: { x: number; y: number }, b: { x: number; y: number }): number {
  const dx = Math.min(Math.abs(a.x - b.x), WORLD_WIDTH - Math.abs(a.x - b.x));
  const dy = Math.min(Math.abs(a.y - b.y), WORLD_HEIGHT - Math.abs(a.y - b.y));
  return dx * dx + dy * dy;
}

export function isArtifactContact(
  agent: { x: number; y: number },
  artifact: { x: number; y: number },
): boolean {
  return distanceSquared(agent, artifact) <= ARTIFACT_CONTACT_RADIUS ** 2;
}

function nearest<T extends { x: number; y: number }>(
  origin: { x: number; y: number },
  items: T[],
): T | undefined {
  let result: T | undefined;
  let best = Number.POSITIVE_INFINITY;
  for (const item of items) {
    const distance = distanceSquared(origin, item);
    if (distance < best) {
      result = item;
      best = distance;
    }
  }
  return result;
}

function createTerrain(seed: number): Tile[] {
  const result: Tile[] = [];
  for (let y = 0; y < WORLD_HEIGHT; y += 1) {
    for (let x = 0; x < WORLD_WIDTH; x += 1) {
      const elevation =
        toroidalField(seed, x, y, WORLD_WIDTH, WORLD_HEIGHT) * 0.68 +
        toroidalField(seed + 83, x, y, WORLD_WIDTH, WORLD_HEIGHT, 3) * 0.32;
      const ecology = toroidalField(seed + 173, x, y, WORLD_WIDTH, WORLD_HEIGHT, 2);
      const geology = toroidalField(seed + 509, x, y, WORLD_WIDTH, WORLD_HEIGHT, 4);
      let terrain: TerrainKind = "plain";
      if (elevation < 0.27) terrain = "deep-water";
      else if (elevation < 0.35) terrain = "tidal";
      else if (geology > 0.7) terrain = "mineral";
      else if (ecology > 0.7) terrain = "fungus";
      else if (ecology < 0.32) terrain = "chitin";
      else if (geology < 0.38) terrain = "cellulose";
      const detail = hashNoise(seed, x, y);
      result.push({
        terrain,
        richness: terrain === "deep-water" ? 0 : 0.35 + detail * 0.65,
        moisture: Math.max(0.05, 1 - elevation + detail * 0.16),
        contamination: detail * 0.08,
      });
    }
  }
  return result;
}

function findTerrainPoint(
  terrain: Tile[],
  kind: TerrainKind,
  start: number,
): { x: number; y: number } {
  for (let offset = 0; offset < terrain.length; offset += 1) {
    const index = (start + offset * 37) % terrain.length;
    if (terrain[index]?.terrain === kind)
      return { x: index % WORLD_WIDTH, y: Math.floor(index / WORLD_WIDTH) };
  }
  return { x: start % WORLD_WIDTH, y: Math.floor(start / WORLD_WIDTH) % WORLD_HEIGHT };
}

function createStations(terrain: Tile[], rng: Rng): Station[] {
  const kinds: Station["kind"][] = ["wash", "grind", "weave", "foundry", "assay", "foundry"];
  const desired: TerrainKind[] = ["tidal", "mineral", "cellulose", "plain", "plain", "fungus"];
  return kinds.map((kind, index) => ({
    id: `S${index + 1}`,
    kind,
    ...findTerrainPoint(terrain, desired[index] ?? "plain", rng.int(terrain.length)),
  }));
}

function initialDirective(): AgentDirective {
  return {
    goal: "explore",
    targetMaterial: "water",
    controllerAction: "collect-water",
    note: "observe locally and leave useful work behind",
    source: "instinct",
  };
}

function trajectoryRegion(position: { x: number; y: number }): string {
  return `${Math.floor((position.x / WORLD_WIDTH) * 10)}:${Math.floor((position.y / WORLD_HEIGHT) * 10)}`;
}

function createAgent(
  terrain: Tile[],
  rng: Rng,
  seed: number,
  index: number,
  populationSize: number,
): Agent {
  const position = findTerrainPoint(terrain, "plain", rng.int(terrain.length));
  const id = `A${String(index + 1).padStart(3, "0")}`;
  const name = generateAgentName(`${seed}:${id}`);
  return {
    id,
    name,
    ...position,
    energy: 0.9,
    mode: "surveying",
    inventory: emptyInventory(),
    discoveries: 0,
    artifactsTouched: 0,
    builds: 0,
    crafts: 0,
    curiosity: (index % 17) / 28,
    lastCreativeTick: -CREATIVE_SESSION_COOLDOWN_TICKS,
    materialPurposes: {},
    directive: initialDirective(),
    lastDecisionTick: 0,
    decisionPhase: decisionPhaseForAgent(id, MODEL_MACROTURN_INTERVAL_TICKS, populationSize),
    nextDecisionTick: nextScheduledDecisionTick(
      0,
      decisionPhaseForAgent(id, MODEL_MACROTURN_INTERVAL_TICKS, populationSize),
    ),
    scriptCursor: 0,
    trail: [position],
    trajectory: {
      pathLength: 0,
      regionsVisited: [trajectoryRegion(position)],
      artifactContactTicks: 0,
      artifactContactRadius: ARTIFACT_CONTACT_RADIUS,
      observedTicks: 0,
    },
    color: Math.floor((index / populationSize) * 360),
    icon: "◎",
    documents: initialDocuments(name),
    script: initialScript(),
    knownActionIds: baseActionLibrary().map((action) => action.id),
    skillLastUsedTick: {},
    heardMessages: [],
  };
}

function createAgents(terrain: Tile[], rng: Rng, seed: number, populationSize: number): Agent[] {
  return Array.from({ length: populationSize }, (_, index) =>
    createAgent(terrain, rng, seed, index, populationSize),
  );
}

export function createInitialWorld(
  seed = 260826081,
  now = Date.now(),
  interactionCondition: InteractionCondition = "full-culture",
  agentCount = AGENT_COUNT,
): WorldState {
  const populationSize = Math.max(1, Math.min(200, Math.floor(agentCount)));
  const rng = new Rng(seed);
  const stationRng = new Rng(seed ^ 0x51a71e);
  const terrain = createTerrain(seed);
  const state: WorldState = {
    version: 11,
    interactionCondition,
    targetAgentCount: populationSize,
    seed,
    rngState: rng.snapshot,
    tick: 0,
    lastAdvancedAt: now,
    tickEpochs: [{ fromTick: 0, msPerTick: LEGACY_MS_PER_TICK }],
    terrain,
    agents: createAgents(terrain, rng, seed, populationSize),
    artifacts: [],
    discoveryFrontierPerformance: 0,
    discoveryFrontierArea: 0,
    discoveryFrontierTrackedTicks: 0,
    stations: createStations(terrain, stationRng),
    events: [],
    occupancy: emptyOccupancy(0),
    actionLibrary: baseActionLibrary(),
    fossils: emptyFossilRecord(),
    messages: [],
    metrics: emptyMetrics(),
    llm: {
      callsToday: 0,
      callDay: new Date(now).toISOString().slice(0, 10),
      totalCalls: 0,
      totalCost: 0,
      holdWakeUps: 0,
      holdSkipsScheduled: 0,
    },
  };
  state.rngState = rng.snapshot;
  state.metrics = calculateMetrics(state);
  return state;
}

export function ensureAgentOperatingSystem(state: WorldState): WorldState {
  const previousVersion = Number(state.version);
  state.version = 11;
  state.interactionCondition ??= "full-culture";
  if (!state.tickEpochs?.length)
    state.tickEpochs = [{ fromTick: 0, msPerTick: LEGACY_MS_PER_TICK }];
  state.targetAgentCount = Math.max(
    state.agents.length,
    Math.max(
      1,
      Math.min(200, Math.floor(state.targetAgentCount ?? (state.agents.length || AGENT_COUNT))),
    ),
  );
  state.actionLibrary ??= [];
  const aliases = normalizeActionLibrary(state.actionLibrary);
  state.messages ??= [];
  state.llm.holdWakeUps ??= 0;
  state.llm.holdSkipsScheduled ??= 0;
  for (const message of state.messages) {
    message.deliverAtTick ??= message.tick;
    if (previousVersion < 9) message.deliveredTick ??= message.tick;
    else if (
      message.deliveredTick !== undefined &&
      message.deliveredTick < (message.deliverAtTick ?? message.tick)
    )
      message.deliveredTick = undefined;
  }
  const priorArtifacts: Artifact[] = [];
  for (const artifact of state.artifacts) {
    artifact.creatorId ??=
      artifact.id.match(/-(A\d{3})$/u)?.[1] ?? artifact.authors.at(-1) ?? artifact.authors[0]!;
    artifact.adopters ??= [];
    artifact.contributors ??= [artifact.creatorId];
    artifact.storedWater ??= 0;
    artifact.reserve ??= INITIAL_ARTIFACT_RESERVE;
    artifact.flux ??= {
      waterCollected: 0,
      contaminationRemoved: 0,
      reserveConsumed: 0,
      maintenanceInput: 0,
    };
    artifact.fluxTrackingStartedTick ??= state.tick;
    artifact.serviceInspectedBy ??= [];
    artifact.validation = {
      ...artifactValidationEvidence(artifact, priorArtifacts),
      ...artifact.validation,
      serviceObserved:
        artifact.validation?.serviceObserved ?? artifact.serviceInspectedBy.length > 0,
    };
    artifact.validated = Object.values(artifact.validation).every(Boolean);
    artifact.lastService ??= 0;
    artifact.serviceEma ??= 0;
    artifact.serviceIntegral ??= 0;
    artifact.serviceObservedTicks ??= 0;
    artifact.serviceTrackingStartedTick ??= state.tick;
    priorArtifacts.push(artifact);
  }
  state.discoveryFrontierPerformance ??= state.artifacts.reduce(
    (best, artifact) => Math.max(best, artifact.performance),
    0,
  );
  state.discoveryFrontierArea ??= 0;
  state.discoveryFrontierTrackedTicks ??= 0;
  state.occupancy = ensureOccupancy(state.occupancy, state.tick);
  if (state.agents.length < state.targetAgentCount) {
    const rng = new Rng(state.rngState);
    while (state.agents.length < state.targetAgentCount)
      state.agents.push(
        createAgent(state.terrain, rng, state.seed, state.agents.length, state.targetAgentCount),
      );
    state.rngState = rng.snapshot;
  }
  const baseIds = baseActionLibrary().map((action) => action.id);
  for (const agent of state.agents) {
    agent.trail ??= [{ x: agent.x, y: agent.y }];
    agent.trajectory ??= {
      pathLength: Math.max(0, agent.trail.length - 1),
      regionsVisited: [...new Set(agent.trail.map(trajectoryRegion))],
      artifactContactTicks: 0,
      artifactContactRadius: ARTIFACT_CONTACT_RADIUS,
      observedTicks: 0,
    };
    if (agent.trajectory.artifactContactRadius !== ARTIFACT_CONTACT_RADIUS) {
      agent.trajectory.artifactContactTicks = 0;
      agent.trajectory.observedTicks = 0;
      agent.trajectory.artifactContactRadius = ARTIFACT_CONTACT_RADIUS;
    }
    agent.icon ??= "◎";
    agent.documents ??= initialDocuments(agent.name);
    agent.script ??= initialScript();
    agent.decisionPhase = Number.isInteger(agent.decisionPhase)
      ? ((agent.decisionPhase % MODEL_MACROTURN_INTERVAL_TICKS) + MODEL_MACROTURN_INTERVAL_TICKS) %
        MODEL_MACROTURN_INTERVAL_TICKS
      : decisionPhaseForAgent(agent.id, MODEL_MACROTURN_INTERVAL_TICKS, state.targetAgentCount);
    agent.nextDecisionTick =
      Number.isInteger(agent.nextDecisionTick) && agent.nextDecisionTick > state.tick
        ? agent.nextDecisionTick
        : nextScheduledDecisionTick(state.tick, agent.decisionPhase);
    agent.scriptCursor = Number.isInteger(agent.scriptCursor) ? Math.max(0, agent.scriptCursor) : 0;
    agent.crafts ??= 0;
    agent.curiosity = Number.isFinite(agent.curiosity)
      ? Math.max(0, Math.min(1, agent.curiosity))
      : ((Number(agent.id.slice(1)) - 1) % 17) / 28;
    agent.lastCreativeTick ??= state.tick - CREATIVE_SESSION_COOLDOWN_TICKS;
    agent.materialPurposes ??= {};
    agent.knownActionIds ??= [...baseIds];
    agent.heardMessages ??= [];
    agent.directive.actionId =
      aliases.get(agent.directive.actionId ?? "") ?? agent.directive.actionId;
    agent.script.actionId = aliases.get(agent.script.actionId) ?? agent.script.actionId;
    agent.knownActionIds = [...new Set(agent.knownActionIds.map((id) => aliases.get(id) ?? id))];
    for (const id of baseIds) if (!agent.knownActionIds.includes(id)) agent.knownActionIds.push(id);
  }
  ensurePruningState(state);
  return state;
}

export function decisionPhaseForAgent(
  agentId: string,
  interval = MODEL_MACROTURN_INTERVAL_TICKS,
  populationSize = AGENT_COUNT,
): number {
  const ordinal = Number(agentId.slice(1));
  if (!Number.isInteger(ordinal) || ordinal < 1) return 0;
  return Math.floor(((ordinal - 1) * interval) / Math.max(1, populationSize));
}

export function nextScheduledDecisionTick(
  currentTick: number,
  phase: number,
  interval = MODEL_MACROTURN_INTERVAL_TICKS,
): number {
  const normalizedPhase = ((phase % interval) + interval) % interval;
  const delta = (normalizedPhase - (currentTick % interval) + interval) % interval;
  return currentTick + (delta === 0 ? interval : delta);
}

export function decisionAgentsDue(
  state: WorldState,
  candidateTick: number,
  interval = DECISION_CHECK_INTERVAL_TICKS,
): Agent[] {
  return state.agents
    .filter(
      (agent) =>
        agent.nextDecisionTick === candidateTick &&
        (candidateTick - agent.decisionPhase) % interval === 0,
    )
    .sort((a, b) => a.id.localeCompare(b.id));
}

// A wake-up only pulls a held decision back to the agent's next check tick after the current tick.
// An agent gets at most one early wake per macroturn, so a lasting condition cannot call the model
// at every check; a later wake waits until a macroturn has passed since the previous one.
export function wakeHoldingAgent(
  state: WorldState,
  agent: Agent,
  interval = MODEL_MACROTURN_INTERVAL_TICKS,
): boolean {
  const earliest =
    agent.lastWakeTick === undefined
      ? state.tick
      : Math.max(state.tick, agent.lastWakeTick + interval - 1);
  const wakeTick = nextScheduledDecisionTick(
    earliest,
    agent.decisionPhase,
    DECISION_CHECK_INTERVAL_TICKS,
  );
  if (agent.nextDecisionTick <= wakeTick) return false;
  state.llm.holdSkipsScheduled -= Math.floor((agent.nextDecisionTick - wakeTick) / interval);
  state.llm.holdWakeUps += 1;
  agent.nextDecisionTick = wakeTick;
  agent.lastWakeTick = wakeTick;
  return true;
}

export function decisionHoldStats(state: WorldState, interval = MODEL_MACROTURN_INTERVAL_TICKS) {
  // Skipped macroturn slots still ahead of the current tick in each agent's hold.
  const pendingHoldSkips = state.agents.reduce(
    (total, agent) =>
      total + Math.max(0, Math.floor((agent.nextDecisionTick - state.tick - 1) / interval)),
    0,
  );
  return {
    meanScheduledHoldMacroturns: state.agents.length
      ? state.agents.reduce((total, agent) => total + (agent.directive.holdMacroturns ?? 1), 0) /
        state.agents.length
      : 1,
    wakeUps: state.llm.holdWakeUps,
    decisionsAvoided: Math.max(0, state.llm.holdSkipsScheduled - pendingHoldSkips),
    pendingHoldSkips,
  };
}

function emptyMetrics(): WorldMetrics {
  return {
    activeAgents: AGENT_COUNT,
    artifacts: 0,
    bestArtifactPerformance: 0,
    discoveryFrontierPerformance: 0,
    discoveryFrontierAuc: 0,
    validatedInventions: 0,
    forkDepth: 0,
    artifactCenteredFraction: 0,
    portfolioResilience: 0,
    physicalReuseFraction: 0,
    openRouterCalls: 0,
    openRouterCost: 0,
    meanPathLength: 0,
    meanRegionsVisited: 0,
    artifactContactRate: 0,
    spatialEntropy: 0,
    operationalWaterCollected: 0,
    operationalContaminationRemoved: 0,
    operationalReserveConsumed: 0,
    maintenanceMaterialInput: 0,
  };
}

export function addEvent(
  state: WorldState,
  kind: WorldEvent["kind"],
  text: string,
  x: number,
  y: number,
  tick = state.tick,
): void {
  const prefix = `${tick}-${state.rngState}-`;
  const sequence = state.events.reduce(
    (next, event) =>
      event.id.startsWith(prefix)
        ? Math.max(next, Number(event.id.slice(prefix.length)) + 1)
        : next,
    0,
  );
  state.events.unshift({
    id: `${prefix}${sequence}`,
    tick,
    kind,
    text,
    x,
    y,
  });
  state.events.length = Math.min(state.events.length, 28);
}

export function normalizeSpeech(value: string): string {
  const firstSentence = value.replace(/\s+/g, " ").trim().split(/[.!?]/u)[0] ?? "";
  const words = firstSentence.match(/[\p{L}\p{N}'’-]+/gu)?.slice(0, 9) ?? [];
  return `${words.length ? words.join(" ") : "No clear sign here"}.`;
}

export function deliverSpeech(
  state: WorldState,
  fromId: string,
  rawSpeech: string,
  tick = state.tick,
): boolean {
  if (!mechanismsForCondition(state.interactionCondition).communication) return false;
  const sender = state.agents.find((agent) => agent.id === fromId);
  if (!sender) return false;
  const recipient = state.agents
    .filter((agent) => agent.id !== fromId)
    .map((agent) => ({ agent, distance: distanceSquared(sender, agent) }))
    .filter(({ distance }) => distance <= 64)
    .sort((a, b) => a.distance - b.distance || a.agent.id.localeCompare(b.agent.id))[0]?.agent;
  if (!recipient) return false;
  const text = normalizeSpeech(rawSpeech);
  sender.lastSpeech = text;
  // A holding recipient hears queued speech at its next actual decision, including an early wake-up.
  const deliverAtTick = nextScheduledDecisionTick(
    tick,
    recipient.decisionPhase,
    DECISION_CHECK_INTERVAL_TICKS,
  );
  state.messages.unshift({
    id: `M${tick}-${fromId}-${recipient.id}-${state.messages.length}`,
    tick,
    fromId,
    toId: recipient.id,
    text,
    deliverAtTick,
  });
  state.messages.length = Math.min(state.messages.length, 128);
  return true;
}

export function deliverMessagesDue(
  state: WorldState,
  recipientId: string,
  candidateTick: number,
): number {
  if (!mechanismsForCondition(state.interactionCondition).communication) return 0;
  const recipient = state.agents.find((agent) => agent.id === recipientId);
  if (!recipient) return 0;
  const pending = state.messages
    .filter(
      (message) =>
        message.toId === recipientId &&
        message.deliveredTick === undefined &&
        (message.deliverAtTick ?? message.tick) <= candidateTick,
    )
    .sort((first, second) => first.tick - second.tick || first.id.localeCompare(second.id));
  for (const message of pending) {
    message.deliveredTick = candidateTick;
    recipient.heardMessages.push({
      tick: message.tick,
      fromId: message.fromId,
      text: message.text,
    });
  }
  recipient.heardMessages = recipient.heardMessages.slice(-4);
  return pending.length;
}

function localSpeech(state: WorldState, agent: Agent): string {
  const tile = tileAt(state, agent.x, agent.y);
  const material = materialForTerrain[tile.terrain];
  if (tile.contamination > 0.55) return "Bad rot here, keep away.";
  if (agent.energy < 0.3) return "Energy low, need water.";
  if (material && tile.richness > 0.62) return `${material} rich here, come gather.`;
  const artifact = nearest(agent, state.artifacts);
  if (artifact && distanceSquared(agent, artifact) <= 9)
    return `${artifact.material} machine works here, come see.`;
  return "Ground plain here, keep searching.";
}

// Tile kinds are fixed when the terrain is generated, so each terrain array's sampled tiles are
// grouped by material once, in scan order; a search then visits only its material's tiles.
const sampledTilesByMaterial = new WeakMap<Tile[], Record<MaterialKind, Vec2[]>>();

function sampledMaterialTiles(terrain: Tile[], material: MaterialKind): Vec2[] {
  let byMaterial = sampledTilesByMaterial.get(terrain);
  if (!byMaterial) {
    byMaterial = { water: [], fungus: [], mineral: [], cellulose: [], chitin: [] };
    for (let y = 0; y < WORLD_HEIGHT; y += 2) {
      for (let x = 0; x < WORLD_WIDTH; x += 2) {
        const tileMaterial = materialForTerrain[terrain[tileIndex(x, y)]!.terrain];
        if (tileMaterial) byMaterial[tileMaterial].push({ x, y });
      }
    }
    sampledTilesByMaterial.set(terrain, byMaterial);
  }
  return byMaterial[material];
}

function resourcePosition(
  state: WorldState,
  material: MaterialKind,
  agent: Agent,
): { x: number; y: number } {
  const identitySeed = state.seed ^ (Number(agent.id.slice(1)) || 1);
  let bestViable: { x: number; y: number } | undefined;
  let bestViableScore = Number.POSITIVE_INFINITY;
  let richestFallback: { x: number; y: number } | undefined;
  let richestFallbackValue = Number.NEGATIVE_INFINITY;
  let richestFallbackDistance = Number.POSITIVE_INFINITY;
  for (const point of sampledMaterialTiles(state.terrain, material)) {
    const { x, y } = point;
    const tile = tileAt(state, x, y);
    const distance = distanceSquared(agent, point);
    if (
      tile.richness > richestFallbackValue ||
      (tile.richness === richestFallbackValue && distance < richestFallbackDistance)
    ) {
      richestFallback = point;
      richestFallbackValue = tile.richness;
      richestFallbackDistance = distance;
    }
    if (tile.richness < 0.12) continue;
    const score = distance + (1 - tile.richness) * 3 + hashNoise(identitySeed, x, y) * 2;
    if (score < bestViableScore) {
      bestViable = point;
      bestViableScore = score;
    }
  }
  // Callers only read the target, but hand out a copy so the shared index stays untouched.
  const target = bestViable ?? richestFallback;
  return target ? { x: target.x, y: target.y } : { x: agent.x, y: agent.y };
}

function stepToward(agent: Agent, target: { x: number; y: number }, rng: Rng): void {
  const dxRaw = target.x - agent.x;
  const dyRaw = target.y - agent.y;
  const dx = Math.abs(dxRaw) > WORLD_WIDTH / 2 ? -Math.sign(dxRaw) : Math.sign(dxRaw);
  const dy = Math.abs(dyRaw) > WORLD_HEIGHT / 2 ? -Math.sign(dyRaw) : Math.sign(dyRaw);
  if (dx !== 0 && dy !== 0) {
    if (rng.chance(0.5)) agent.x = wrap(agent.x + dx, WORLD_WIDTH);
    else agent.y = wrap(agent.y + dy, WORLD_HEIGHT);
  } else {
    agent.x = wrap(agent.x + dx, WORLD_WIDTH);
    agent.y = wrap(agent.y + dy, WORLD_HEIGHT);
  }
}

function roam(agent: Agent, rng: Rng): void {
  const directions = [
    { x: 1, y: 0 },
    { x: -1, y: 0 },
    { x: 0, y: 1 },
    { x: 0, y: -1 },
  ] as const;
  const direction = rng.pick(directions);
  agent.x = wrap(agent.x + direction.x, WORLD_WIDTH);
  agent.y = wrap(agent.y + direction.y, WORLD_HEIGHT);
}

function recordTrail(agent: Agent, state: WorldState): void {
  agent.trajectory.observedTicks += 1;
  state.occupancy.modes[agent.mode][tileIndex(agent.x, agent.y)] += 1;
  const artifact = nearest(agent, state.artifacts);
  if (artifact && isArtifactContact(agent, artifact)) agent.trajectory.artifactContactTicks += 1;
  const previous = agent.trail.at(-1);
  if (previous?.x === agent.x && previous.y === agent.y) return;
  if (previous) agent.trajectory.pathLength += Math.sqrt(distanceSquared(previous, agent));
  agent.trail.push({ x: agent.x, y: agent.y });
  if (agent.trail.length > 36) agent.trail.shift();
  const region = trajectoryRegion(agent);
  if (!agent.trajectory.regionsVisited.includes(region))
    agent.trajectory.regionsVisited.push(region);
}

function gather(agent: Agent, state: WorldState, rng: Rng): boolean {
  const tile = tileAt(state, agent.x, agent.y);
  const material = materialForTerrain[tile.terrain];
  if (!material || tile.richness < 0.08) return false;
  const neededForCraft =
    agent.craftingTarget !== undefined &&
    agent.inventory[material] < craftingRequirement(agent.craftingTarget.ingredients, material);
  if (!neededForCraft && materialStockSatisfied(agent, material)) return false;
  const amount = Math.min(tile.richness, 0.45 + rng.next() * 0.45);
  agent.inventory[material] += amount;
  tile.richness = Math.max(0.02, tile.richness - amount * 0.035);
  agent.mode = "harvesting";
  if (agent.craftingTarget?.ingredients.includes(material)) {
    agent.materialPurposes[material] = agent.craftingTarget.purpose;
  }
  if (rng.chance(0.035)) {
    agent.discoveries += 1;
    addEvent(state, "discovery", `${agent.name} mapped a rich ${material} seam`, agent.x, agent.y);
  }
  return true;
}

/** How much of a material an agent stocks before gathering it stops. */
export function stockTarget(material: MaterialKind, energy: number): number {
  if (material === "water") return energy < 0.55 ? 4 : 3;
  return 6;
}

function materialStockTarget(agent: Agent, material: MaterialKind): number {
  return stockTarget(material, agent.energy);
}

function materialStockSatisfied(agent: Agent, material: MaterialKind): boolean {
  return agent.inventory[material] >= materialStockTarget(agent, material);
}

function mostNeededMaterial(agent: Agent): MaterialKind {
  const ordinal = Number(agent.id.slice(1));
  const offset = Number.isInteger(ordinal) && ordinal > 0 ? (ordinal - 1) % materials.length : 0;
  const rotated = [...materials.slice(offset), ...materials.slice(0, offset)];
  return rotated.reduce((needed, material) => {
    const pressure = agent.inventory[material] / materialStockTarget(agent, material);
    const neededPressure = agent.inventory[needed] / materialStockTarget(agent, needed);
    return pressure < neededPressure ? material : needed;
  });
}

function sustainFromCarriedWater(agent: Agent): void {
  if (agent.energy >= 0.72 || agent.inventory.water <= 0) return;
  const sip = Math.min(CARRIED_WATER_SIP, agent.inventory.water);
  agent.inventory.water -= sip;
  agent.energy = Math.min(1, agent.energy + sip * CARRIED_WATER_ENERGY);
}

function craftingRequirement(
  ingredients: [MaterialKind, MaterialKind],
  material: MaterialKind,
): number {
  return ingredients.filter((ingredient) => ingredient === material).length * CRAFT_INGREDIENT_COST;
}

export function missingCraftingMaterial(agent: Agent): MaterialKind | undefined {
  const target = agent.craftingTarget;
  if (!target) return undefined;
  return [...new Set(target.ingredients)].find(
    (material) => agent.inventory[material] < craftingRequirement(target.ingredients, material),
  );
}

function clearCraftingPurpose(agent: Agent, target: CraftingTarget): void {
  for (const material of new Set(target.ingredients)) delete agent.materialPurposes[material];
}

function consumeCraftingMaterials(agent: Agent, target: CraftingTarget): void {
  for (const material of materials) {
    agent.inventory[material] -= craftingRequirement(target.ingredients, material);
  }
}

export function completeCrafting(agent: Agent, state: WorldState): boolean {
  const target = agent.craftingTarget;
  if (!target || missingCraftingMaterial(agent)) return false;

  if (target.mode === "creative") {
    const proposal = target.proposal;
    const libraryBefore = [...state.actionLibrary];
    const action = proposal
      ? registerAction(state.actionLibrary, proposal, agent.id, state.tick, target.ingredients)
      : undefined;
    retireEvictedSkills(
      state,
      libraryBefore.filter((candidate) => !state.actionLibrary.includes(candidate)),
    );
    consumeCraftingMaterials(agent, target);
    clearCraftingPurpose(agent, target);
    agent.craftingTarget = undefined;
    agent.lastCreativeTick = state.tick;
    if (!action) {
      agent.script.lastResult = "mix reproduced an existing behavior";
      agent.documents.memoryMd =
        `# MEMORY.md\nT${state.tick}: Tested ${target.ingredients.join(" + ")} for ${target.actionName}. ` +
        "The materials were consumed, but no novel behavior was built; curiosity remains.";
      addEvent(
        state,
        "creative",
        `${agent.name} tested ${target.ingredients.join(" + ")} · no novel behavior`,
        agent.x,
        agent.y,
      );
      return true;
    }
    if (!agent.knownActionIds.includes(action.id)) agent.knownActionIds.push(action.id);
    touchSkill(agent, action.id, state.tick);
    agent.directive.actionId = action.id;
    agent.discoveries += 1;
    agent.crafts += 1;
    agent.curiosity = 0;
    agent.mode = "creating";
    agent.documents.memoryMd =
      `# MEMORY.md\nT${state.tick}: Built ${action.name} from ${target.ingredients.join(" + ")}. ` +
      `The materials were stored to ${target.purpose}.`;
    addEvent(
      state,
      "creative",
      `${agent.name} mixed ${target.ingredients.join(" + ")} → ${action.icon} ${action.name}${isFossilSkill(state, action.id) ? " · rediscovered" : ""}`,
      agent.x,
      agent.y,
    );
    return true;
  }

  const action = state.actionLibrary.find(
    (candidate) => candidate.id === target.actionId && candidate.recipe,
  );
  if (!action) {
    clearCraftingPurpose(agent, target);
    agent.craftingTarget = undefined;
    agent.documents.memoryMd =
      `# MEMORY.md\nT${state.tick}: Could not craft ${target.actionName}; its shared recipe was no longer available. ` +
      "Reserved materials were released and curiosity remains.";
    addEvent(
      state,
      "failure",
      `${agent.name} released an unavailable recipe for ${target.actionName}`,
      agent.x,
      agent.y,
    );
    return true;
  }
  consumeCraftingMaterials(agent, target);
  clearCraftingPurpose(agent, target);
  agent.craftingTarget = undefined;
  if (!agent.knownActionIds.includes(action.id)) agent.knownActionIds.push(action.id);
  touchSkill(agent, action.id, state.tick);
  agent.crafts += 1;
  agent.curiosity = 0;
  agent.mode = "crafting";
  agent.documents.memoryMd =
    `# MEMORY.md\nT${state.tick}: Crafted ${action.name} from ${target.ingredients.join(" + ")}. ` +
    `The materials were stored to ${target.purpose}.`;
  addEvent(
    state,
    "craft",
    `${agent.name} crafted ${action.icon} ${action.name} from ${target.ingredients.join(" + ")}`,
    agent.x,
    agent.y,
  );
  return true;
}

export function canBuild(agent: Agent): MaterialKind | undefined {
  return materials
    .filter((material) => material !== "water")
    .sort((a, b) => agent.inventory[b] - agent.inventory[a])
    .find((material) => agent.inventory[material] >= 5 && agent.inventory.water >= 1.5);
}

export function nearestProcessingStation(
  agent: Agent,
  state: WorldState,
  material: MaterialKind,
): Station | undefined {
  const requiredKind = processingStationForMaterial[material];
  return nearest(
    agent,
    state.stations.filter((station) => station.kind === requiredKind),
  );
}

export function controllerBehaviorSignature(controller: Controller): string {
  return `${controller.sensor}:${controller.action}:${Math.round(controller.threshold * 10)}`;
}

function hasCompleteSpecification(specification: ArtifactSpecification | undefined): boolean {
  return Boolean(
    specification &&
    specification.name.trim() &&
    specification.claimedFunction.trim() &&
    specification.architecture.trim() &&
    specification.bioInspiration.trim() &&
    specification.predictedEffects.trim(),
  );
}

function sanitizeArtifactSpecification(
  specification: ArtifactSpecification | undefined,
): ArtifactSpecification | undefined {
  if (!hasCompleteSpecification(specification)) return undefined;
  return {
    name: specification!.name.trim().slice(0, 40),
    claimedFunction: specification!.claimedFunction.trim().slice(0, 140),
    architecture: specification!.architecture.trim().slice(0, 140),
    bioInspiration: specification!.bioInspiration.trim().slice(0, 100),
    predictedEffects: specification!.predictedEffects.trim().slice(0, 140),
  };
}

export function artifactValidationEvidence(
  artifact: Artifact,
  priorArtifacts: readonly Artifact[],
): NonNullable<Artifact["validation"]> {
  const signature = controllerBehaviorSignature(artifact.controller);
  return {
    testedMaterial:
      Number.isFinite(artifact.performance) &&
      artifact.performance >= 0 &&
      artifact.performance <= 1,
    completeSpecification: hasCompleteSpecification(artifact.specification),
    installedAgentController:
      /^A\d{3}$/u.test(artifact.creatorId) && artifact.controller.revision >= 1,
    performanceThreshold: artifact.performance >= 0.57,
    processProvenance: Boolean(artifact.stationId && artifact.process),
    behaviorallyNovel: !priorArtifacts.some(
      (candidate) => controllerBehaviorSignature(candidate.controller) === signature,
    ),
    serviceObserved: (artifact.serviceInspectedBy?.length ?? 0) > 0,
  };
}

export function controllerBehaviorDiffers(parent: Controller, child: Controller): boolean {
  return (
    parent.sensor !== child.sensor ||
    parent.action !== child.action ||
    parent.threshold !== child.threshold
  );
}

function controllerFor(agent: Agent, parent: Artifact | undefined, rng: Rng): Controller {
  if (parent) {
    const child: Controller = {
      ...parent.controller,
      action: rng.chance(0.72) ? agent.directive.controllerAction : parent.controller.action,
      threshold: Math.max(
        0.18,
        Math.min(0.82, parent.controller.threshold + (rng.next() - 0.5) * 0.18),
      ),
      revision: parent.controller.revision + 1,
    };
    if (!controllerBehaviorDiffers(parent.controller, child)) {
      child.threshold =
        parent.controller.threshold >= 0.82 ? 0.81 : parent.controller.threshold + 0.01;
    }
    return child;
  }
  const sensor: Controller["sensor"] =
    agent.directive.controllerAction === "remediate"
      ? "contamination"
      : agent.directive.controllerAction === "heal"
        ? "health"
        : "moisture";
  return {
    sensor,
    threshold: 0.34 + rng.next() * 0.34,
    action: agent.directive.controllerAction,
    revision: 1,
  };
}

function artifactPerformance(
  material: MaterialKind,
  controller: Controller,
  tile: Tile,
  rng: Rng,
): number {
  const actionFit: Record<ControllerAction, number> = {
    "collect-water": 1 - tile.moisture,
    remediate: tile.contamination + 0.45,
    heal: 0.58,
    grow: tile.richness,
    signal: 0.42,
  };
  const materialFit: Record<MaterialKind, number> = {
    water: 0.42,
    fungus: controller.action === "heal" ? 0.78 : 0.58,
    mineral: controller.action === "remediate" ? 0.74 : 0.64,
    cellulose: controller.action === "collect-water" ? 0.73 : 0.57,
    chitin: controller.action === "heal" ? 0.71 : 0.62,
  };
  return Math.max(
    0.12,
    Math.min(
      0.92,
      materialFit[material] * 0.55 + actionFit[controller.action] * 0.3 + rng.next() * 0.15,
    ),
  );
}

/**
 * Returns true when the agent already owns a standing, unadopted artifact at the
 * given station, which blocks building or forking another copy there.
 */
export function isBuildBlockedAtStation(
  agent: Pick<Agent, "id">,
  state: Pick<WorldState, "artifacts">,
  stationId: string,
): boolean {
  return state.artifacts.some(
    (artifact) =>
      artifact.creatorId === agent.id &&
      artifact.stationId === stationId &&
      artifact.health > 0.08 &&
      artifact.adopters.length === 0,
  );
}

function build(agent: Agent, state: WorldState, rng: Rng): boolean {
  const material = canBuild(agent);
  if (!material) return false;
  const station = nearestProcessingStation(agent, state, material);
  if (!station || distanceSquared(agent, station) > PROCESSING_RADIUS_SQUARED) return false;
  const mechanisms = mechanismsForCondition(state.interactionCondition);
  const parent = nearest(agent, state.artifacts);
  const canFork =
    mechanisms.programInheritance &&
    parent &&
    distanceSquared(agent, parent) <= 16 &&
    parent.authors[0] !== agent.id;
  // An agent does not pile up artifacts, forks included: while its own standing artifact from this
  // station has no adopter, a new build or fork there fails. The agent keeps its program until its
  // hold ends.
  if (isBuildBlockedAtStation(agent, state, station.id)) return false;
  const controller = controllerFor(agent, canFork ? parent : undefined, rng);
  const generation = canFork ? parent.generation + 1 : 1;
  const id = `T${String(state.tick).padStart(6, "0")}-${agent.id}`;
  const specification = mechanisms.artifactSpecifications
    ? sanitizeArtifactSpecification(agent.directive.artifactSpecification)
    : undefined;
  const name = specification?.name ?? `${rng.pick(artifactWords[material])} ${rng.pick(formWords)}`;
  const performance = artifactPerformance(
    material,
    controller,
    tileAt(state, agent.x, agent.y),
    rng,
  );
  const artifact: Artifact = {
    id,
    name,
    x: agent.x,
    y: agent.y,
    material,
    health: 1,
    performance,
    generation,
    parentId: canFork ? parent.id : undefined,
    creatorId: agent.id,
    authors: canFork ? [...new Set([...parent.authors, agent.id])].slice(-6) : [agent.id],
    contributors: [agent.id],
    adopters: [],
    controller,
    stationId: station.id,
    process: station.kind,
    specification,
    serviceInspectedBy: [],
    lastService: 0,
    serviceEma: 0,
    serviceIntegral: 0,
    serviceObservedTicks: 0,
    serviceTrackingStartedTick: state.tick,
    storedWater: 0,
    reserve: INITIAL_ARTIFACT_RESERVE,
    flux: {
      waterCollected: 0,
      contaminationRemoved: 0,
      reserveConsumed: 0,
      maintenanceInput: 0,
    },
    fluxTrackingStartedTick: state.tick,
    builtAt: state.tick,
    lastTouchedTick: state.tick,
    uses: 0,
    validated: false,
  };
  artifact.validation = artifactValidationEvidence(artifact, state.artifacts);
  artifact.validated = Object.values(artifact.validation).every(Boolean);
  state.discoveryFrontierPerformance = Math.max(state.discoveryFrontierPerformance, performance);
  agent.inventory[material] -= 5;
  agent.inventory.water -= 1.5;
  agent.builds += 1;
  agent.mode = canFork ? "forking" : "fabricating";
  agent.forkedProgramId = canFork ? parent.id : undefined;
  if (canFork) parent.lastTouchedTick = state.tick;
  state.artifacts.push(artifact);
  if (state.artifacts.length > 140) {
    // A full world retires, oldest first: a dead artifact nobody used or adopted, then any
    // unused one, then a dead one, then the oldest. Artifacts remain while agents use them, so
    // a dead hub that bots still visit outlasts unused work. Artifacts built this tick are never
    // candidates: they have had no chance to be used.
    const candidate = (test: (artifact: Artifact) => boolean) =>
      state.artifacts.findIndex((artifact) => artifact.builtAt < state.tick && test(artifact));
    const isUnused = (artifact: Artifact) => artifact.uses === 0 && artifact.adopters.length === 0;
    const isDead = (artifact: Artifact) => artifact.health <= 0.08;
    const order = [
      candidate((artifact) => isDead(artifact) && isUnused(artifact)),
      candidate(isUnused),
      candidate(isDead),
    ];
    const retired = order.find((index) => index >= 0) ?? 0;
    const [removed] = state.artifacts.splice(retired, 1);
    if (removed) fossilizeArtifact(state, removed, "capacity");
  }
  addEvent(
    state,
    canFork ? "fork" : "build",
    canFork
      ? `${agent.name} forked ${parent.name} → ${name} at ${station.kind} · gen ${generation}`
      : `${agent.name} built ${name} at ${station.kind}${artifact.validated ? " · validated" : ""}`,
    artifact.x,
    artifact.y,
  );
  return true;
}

function inspectOrMaintain(agent: Agent, state: WorldState, rng: Rng, repair: boolean): boolean {
  const artifact = nearest(agent, state.artifacts);
  if (!artifact || distanceSquared(agent, artifact) > 5) return false;
  artifact.uses += 1;
  artifact.lastTouchedTick = state.tick;
  agent.artifactsTouched += 1;
  if (agent.id !== artifact.creatorId && !artifact.adopters.includes(agent.id))
    artifact.adopters.push(agent.id);
  if (
    !repair &&
    agent.id !== artifact.creatorId &&
    artifact.lastService! > 0 &&
    !artifact.serviceInspectedBy!.includes(agent.id)
  ) {
    artifact.serviceInspectedBy!.push(agent.id);
    artifact.serviceInspectionTick ??= state.tick;
    artifact.validation!.serviceObserved = true;
    artifact.validated = Object.values(artifact.validation!).every(Boolean);
    addEvent(
      state,
      "discovery",
      `${agent.name} measured ${artifact.name} service${artifact.validated ? " · strictly validated" : ""}`,
      artifact.x,
      artifact.y,
    );
  }
  if (repair && agent.inventory.water >= 0.2) {
    artifact.health = Math.min(1, artifact.health + 0.055);
    agent.inventory.water -= 0.2;
    artifact.flux!.maintenanceInput += 0.2;
    if (!artifact.contributors.includes(agent.id)) artifact.contributors.push(agent.id);
    agent.mode = "maintaining";
    if (rng.chance(0.02))
      addEvent(state, "repair", `${agent.name} restored ${artifact.name}`, artifact.x, artifact.y);
  } else {
    const canInherit = mechanismsForCondition(state.interactionCondition).programInheritance;
    agent.mode = canInherit ? "forking" : "surveying";
    agent.forkedProgramId = canInherit ? artifact.id : undefined;
  }
  return true;
}

function executeAgentScript(agent: Agent, state: WorldState, rng: Rng): boolean {
  if (!agent.script.program.length) {
    agent.script.lastResult = "activity has no bounded primitives";
    return false;
  }
  touchSkill(agent, agent.script.actionId, state.tick);
  const index = agent.scriptCursor % agent.script.program.length;
  const instruction = agent.script.program[index]!;
  agent.scriptCursor = (index + 1) % agent.script.program.length;
  if (instruction === "scan-local") {
    agent.script.lastResult = `scanned ${tileAt(state, agent.x, agent.y).terrain}`;
    return true;
  }
  if (instruction === "gather-local") {
    if (gather(agent, state, rng)) {
      agent.script.lastResult = "gathered local material";
      return true;
    }
  } else if (instruction === "build-local") {
    if (build(agent, state, rng)) {
      agent.script.lastResult = "constructed an artifact";
      return true;
    }
  } else if (instruction === "inspect-local") {
    if (inspectOrMaintain(agent, state, rng, false)) {
      agent.script.lastResult = "inspected an artifact";
      return true;
    }
  } else if (instruction === "repair-local") {
    if (inspectOrMaintain(agent, state, rng, true)) {
      agent.script.lastResult = "maintained an artifact";
      return true;
    }
  } else if (instruction === "craft-local" || instruction === "mix-local") {
    const expectedMode = instruction === "mix-local" ? "creative" : "craft";
    const craftsBefore = agent.crafts;
    if (agent.craftingTarget?.mode === expectedMode && completeCrafting(agent, state)) {
      wakeHoldingAgent(state, agent);
      if (
        !agent.craftingTarget &&
        agent.nextDecisionTick > state.tick + DECISION_CHECK_INTERVAL_TICKS
      ) {
        // Early wake was deferred by the once-per-macroturn cap; switch off the target-less
        // crafting program locally so the agent does not stall and reboot before its next decision.
        const needsWater =
          agent.energy < HOLD_WAKE_ENERGY && agent.inventory.water < HOLD_WAKE_WATER;
        const fallbackGoal: AgentGoal = needsWater ? "gather" : "explore";
        const fallbackAction =
          state.actionLibrary.find((action) => action.id === actionIdForGoal(fallbackGoal)) ??
          state.actionLibrary[0]!;
        agent.directive.goal = fallbackGoal;
        if (needsWater) agent.directive.targetMaterial = "water";
        agent.directive.actionId = fallbackAction.id;
        agent.script = {
          ...agent.script,
          actionId: fallbackAction.id,
          icon: fallbackAction.icon,
          program: [...fallbackAction.program],
        };
        agent.scriptCursor = 0;
      }
      agent.script.lastResult =
        agent.crafts > craftsBefore
          ? expectedMode === "creative"
            ? "built a novel action"
            : "crafted a known action"
          : "tested a material mix without novelty";
      return true;
    }
  } else if (instruction === "seek-crafting-material") {
    const material = missingCraftingMaterial(agent);
    if (material) {
      agent.directive.targetMaterial = material;
      stepToward(agent, resourcePosition(state, material, agent), rng);
      agent.mode = agent.craftingTarget?.mode === "creative" ? "creating" : "crafting";
      agent.script.lastResult = `seeking ${material} for ${agent.craftingTarget?.actionName ?? "craft"}`;
      return true;
    }
  } else if (instruction === "seek-resource") {
    const buildMaterial = agent.directive.goal === "build" ? canBuild(agent) : undefined;
    if (buildMaterial) {
      const station = nearestProcessingStation(agent, state, buildMaterial);
      if (station) {
        stepToward(agent, station, rng);
        agent.mode = "fabricating";
        agent.script.lastResult = `carrying ${buildMaterial} to ${station.kind}`;
        return true;
      }
    }
    let material = agent.directive.targetMaterial;
    if (!agent.materialPurposes[material] && materialStockSatisfied(agent, material)) {
      material = mostNeededMaterial(agent);
      agent.directive.targetMaterial = material;
    }
    stepToward(agent, resourcePosition(state, material, agent), rng);
    agent.mode = "surveying";
    agent.script.lastResult = `seeking ${material}`;
    return true;
  } else if (instruction === "seek-station") {
    const material = canBuild(agent) ?? agent.directive.targetMaterial;
    const station = nearestProcessingStation(agent, state, material);
    if (station) {
      stepToward(agent, station, rng);
      agent.mode = "fabricating";
      agent.script.lastResult = `seeking ${station.kind} for ${material}`;
      return true;
    }
  } else if (instruction === "seek-artifact") {
    const artifact = nearest(agent, state.artifacts);
    if (artifact) {
      stepToward(agent, artifact, rng);
      agent.mode = "surveying";
      agent.script.lastResult = `seeking ${artifact.id}`;
      return true;
    }
  } else if (instruction === "roam") {
    roam(agent, rng);
    agent.mode = "surveying";
    agent.script.lastResult = "surveyed a neighboring tile";
    return true;
  }
  agent.script.lastResult = `${instruction} precondition failed`;
  return false;
}

function advanceAgent(agent: Agent, state: WorldState, rng: Rng): void {
  agent.curiosity = Math.min(1, agent.curiosity + CURIOSITY_PER_TICK);
  sustainFromCarriedWater(agent);
  const acted = executeAgentScript(agent, state, rng);
  agent.failedPrimitiveStreak = acted ? 0 : (agent.failedPrimitiveStreak ?? 0) + 1;
  agent.energy -= acted ? 0.0012 : 0.002;
  const rebooted = agent.energy <= 0;
  if (rebooted) {
    agent.energy = 0.42;
    addEvent(
      state,
      "failure",
      `${agent.name} rebooted after resource exhaustion`,
      agent.x,
      agent.y,
    );
  }
  if (
    rebooted ||
    (agent.energy < HOLD_WAKE_ENERGY && agent.inventory.water < HOLD_WAKE_WATER) ||
    agent.failedPrimitiveStreak >= Math.max(1, agent.script.program.length)
  )
    wakeHoldingAgent(state, agent);
  recordTrail(agent, state);
}

function sensorValue(artifact: Artifact, tile: Tile): number {
  if (artifact.controller.sensor === "contamination") return tile.contamination;
  if (artifact.controller.sensor === "health") return 1 - artifact.health;
  if (artifact.controller.sensor === "nutrients") return 1 - tile.richness;
  return 1 - tile.moisture;
}

function advanceArtifacts(state: WorldState, rng: Rng): void {
  for (const artifact of state.artifacts) {
    const tile = tileAt(state, artifact.x, artifact.y);
    artifact.health = Math.max(0, artifact.health - 0.00007 - tile.contamination * 0.00009);
    let service = 0;
    if (sensorValue(artifact, tile) >= artifact.controller.threshold && artifact.health > 0.05) {
      const strength = artifact.performance * artifact.health * MAX_ARTIFACT_ACTUATION;
      const flux = artifact.flux!;
      if (artifact.controller.action === "collect-water") {
        const amount = Math.min(
          strength,
          tile.moisture,
          Math.max(0, ARTIFACT_STORAGE_CAPACITY - artifact.storedWater!),
        );
        tile.moisture -= amount;
        artifact.storedWater! += amount;
        flux.waterCollected += amount;
        service = amount / MAX_ARTIFACT_ACTUATION;
      }
      if (artifact.controller.action === "remediate") {
        const amount = Math.min(strength, tile.contamination, artifact.reserve! * 2);
        const reserveUsed = amount * 0.5;
        tile.contamination -= amount;
        artifact.reserve! -= reserveUsed;
        flux.contaminationRemoved += amount;
        flux.reserveConsumed += reserveUsed;
        service = amount / MAX_ARTIFACT_ACTUATION;
      }
      if (artifact.controller.action === "heal") {
        const amount = Math.min(strength * 0.8, 1 - artifact.health, artifact.reserve!);
        artifact.health += amount;
        artifact.reserve! -= amount;
        flux.reserveConsumed += amount;
        service = amount / MAX_ARTIFACT_ACTUATION;
      }
      if (artifact.controller.action === "grow") {
        const amount = Math.min(strength * 0.5, 1 - tile.richness, artifact.reserve!);
        tile.richness += amount;
        artifact.reserve! -= amount;
        flux.reserveConsumed += amount;
        service = amount / MAX_ARTIFACT_ACTUATION;
      }
      if (artifact.controller.action === "signal" && rng.chance(0.03)) {
        const agent = nearest(artifact, state.agents);
        if (agent) agent.script.lastResult = `received signal from ${artifact.id}`;
        service = 1;
      }
    }
    artifact.lastService = Math.max(0, Math.min(1, service));
    artifact.serviceEma =
      artifact.serviceEma! * (1 - SERVICE_EMA_ALPHA) + artifact.lastService * SERVICE_EMA_ALPHA;
    artifact.serviceIntegral! += artifact.lastService;
    artifact.serviceObservedTicks! += 1;
  }
}

function advanceEnvironment(state: WorldState): void {
  const phase = state.tick / 260;
  for (let index = state.tick % 23; index < state.terrain.length; index += 23) {
    const tile = state.terrain[index];
    if (!tile) continue;
    const x = index % WORLD_WIDTH;
    const y = Math.floor(index / WORLD_WIDTH);
    const storm = Math.sin(x * 0.12 + phase) * Math.cos(y * 0.09 - phase * 0.7);
    tile.moisture = Math.max(0.03, Math.min(1, tile.moisture + storm * 0.0008));
    tile.contamination = Math.max(
      0,
      Math.min(1, tile.contamination + Math.max(0, storm) * 0.00022 - 0.00005),
    );
    tile.richness = Math.min(1, tile.richness + 0.00008);
    // The sea refills tidal water toward local moisture; a crowded shore still runs dry.
    if (tile.terrain === "tidal")
      tile.richness += Math.max(0, tile.moisture - tile.richness) * TIDAL_REFILL_RATE;
  }
}

export function advanceWorld(state: WorldState, steps = 1, skipAgentId?: string): WorldState {
  ensureAgentOperatingSystem(state);
  const rng = new Rng(state.rngState);
  for (let step = 0; step < steps; step += 1) {
    const frontierBefore = state.discoveryFrontierPerformance;
    state.tick += 1;
    advanceEnvironment(state);
    if (state.tick % PRUNE_INTERVAL_TICKS === 0)
      pruneWorld(state, (text, x, y) => addEvent(state, "prune", text, x, y));
    advanceArtifacts(state, rng);
    for (const agent of state.agents) {
      if (skipAgentId !== undefined && agent.id === skipAgentId) {
        agent.curiosity = Math.min(1, agent.curiosity + CURIOSITY_PER_TICK);
        sustainFromCarriedWater(agent);
        recordTrail(agent, state);
        continue;
      }
      advanceAgent(agent, state, rng);
    }
    if (state.tick % 4 === 0) {
      const speaker = state.agents[Math.floor(state.tick / 4) % state.agents.length];
      if (speaker) deliverSpeech(state, speaker.id, localSpeech(state, speaker));
    }
    state.discoveryFrontierArea += (frontierBefore + state.discoveryFrontierPerformance) / 2;
    state.discoveryFrontierTrackedTicks += 1;
    if (state.tick % 12 === 0) state.metrics = calculateMetrics(state);
  }
  state.rngState = rng.snapshot;
  state.lastAdvancedAt = Date.now();
  return state;
}

export function advanceAgentFreeWorld(state: WorldState, steps = 1): WorldState {
  if (state.agents.length) throw new Error("Agent-free advancement requires an empty population");
  const rng = new Rng(state.rngState);
  for (let step = 0; step < steps; step += 1) {
    state.tick += 1;
    advanceEnvironment(state);
    advanceArtifacts(state, rng);
  }
  state.rngState = rng.snapshot;
  state.metrics = calculateMetrics(state);
  return state;
}

const goalPrimitive: Partial<Record<AgentGoal, ActionPrimitive>> = {
  build: "build-local",
  inspect: "inspect-local",
  maintain: "repair-local",
};

export function applyDirective(
  state: WorldState,
  agentId: string,
  directive: AgentDirective,
  extensionFacilitated = false,
  decisionTick = state.tick,
  interval = MODEL_MACROTURN_INTERVAL_TICKS,
): boolean {
  if (!goals.includes(directive.goal)) return false;
  if (!materials.includes(directive.targetMaterial)) return false;
  if (!controllerActions.includes(directive.controllerAction)) return false;
  if (
    directive.holdMacroturns !== undefined &&
    !holdMacroturnOptions.includes(directive.holdMacroturns)
  )
    return false;
  const agent = state.agents.find((candidate) => candidate.id === agentId);
  if (!agent) return false;
  if (agent.nextDecisionTick !== decisionTick) return false;
  const mechanisms = mechanismsForCondition(state.interactionCondition);
  if (mechanisms.skillLibrary && !agent.craftingTarget && directive.goal === "create") {
    const session = directive.creativeSession;
    const eligible =
      agent.curiosity >= CREATIVE_CURIOSITY_THRESHOLD &&
      decisionTick - agent.lastCreativeTick >= CREATIVE_SESSION_COOLDOWN_TICKS;
    if (
      extensionFacilitated &&
      eligible &&
      session &&
      validateActionProposal(session) &&
      session.ingredients.length === 2 &&
      session.ingredients.every((material) => materials.includes(material)) &&
      session.purpose.trim().length >= 8
    ) {
      agent.craftingTarget = {
        mode: "creative",
        actionName: session.name.trim(),
        ingredients: [...session.ingredients],
        purpose: session.purpose.trim().slice(0, 120),
        proposal: {
          name: session.name,
          icon: session.icon,
          algorithm: session.algorithm,
          program: [...session.program],
        },
        startedTick: decisionTick,
      };
      agent.lastCreativeTick = decisionTick;
      addEvent(
        state,
        "creative",
        `${agent.name} began a creative session: ${session.ingredients.join(" + ")} for ${session.name}`,
        agent.x,
        agent.y,
        decisionTick,
      );
    } else if (eligible) {
      // A refused, invalid, or missing proposal consumes the attempt; curiosity stays
      // unsatisfied. Without this, an agent whose text generation fails stays eligible and is
      // forced back into create at every macroturn.
      agent.lastCreativeTick = decisionTick;
    }
  }
  if (
    mechanisms.skillLibrary &&
    !agent.craftingTarget &&
    directive.goal === "craft" &&
    directive.craftActionId
  ) {
    const action = state.actionLibrary.find(
      (candidate) =>
        candidate.id === directive.craftActionId &&
        candidate.recipe &&
        !agent.knownActionIds.includes(candidate.id),
    );
    if (action?.recipe) {
      agent.craftingTarget = {
        mode: "craft",
        actionId: action.id,
        actionName: action.name,
        ingredients: [...action.recipe],
        purpose: `learn and preserve ${action.name}`,
        startedTick: decisionTick,
      };
    }
  }

  let committedGoal = directive.goal;
  let actionId = directive.actionId;
  let targetMaterial = directive.targetMaterial;
  if (agent.craftingTarget) {
    committedGoal = agent.craftingTarget.mode === "creative" ? "create" : "craft";
    actionId = actionIdForGoal(committedGoal);
    targetMaterial = missingCraftingMaterial(agent) ?? agent.craftingTarget.ingredients[0];
    for (const material of new Set(agent.craftingTarget.ingredients)) {
      agent.materialPurposes[material] = agent.craftingTarget.purpose;
    }
  } else if (committedGoal === "craft" || committedGoal === "create") {
    committedGoal = "explore";
    actionId = "survey";
  }
  if (!agent.knownActionIds.includes(actionId ?? "")) actionId = actionIdForGoal(committedGoal);
  // A learned skill may replace the built-in program only if it can still do the goal's one
  // required step; otherwise a build, inspect, or maintain goal runs a program that never does it.
  const requiredStep = goalPrimitive[committedGoal];
  const chosenProgram = state.actionLibrary.find((action) => action.id === actionId)?.program;
  if (requiredStep && chosenProgram && !chosenProgram.includes(requiredStep))
    actionId = actionIdForGoal(committedGoal);
  const icon = assignableActionIcons.includes(
    directive.icon as (typeof assignableActionIcons)[number],
  )
    ? directive.icon
    : undefined;
  const holdMacroturns = directive.source === "openrouter" ? (directive.holdMacroturns ?? 1) : 1;
  agent.directive = {
    ...directive,
    holdMacroturns,
    goal: committedGoal,
    targetMaterial,
    actionId,
    icon,
    actionProposal: undefined,
    artifactSpecification:
      committedGoal === "build" && mechanisms.artifactSpecifications
        ? sanitizeArtifactSpecification(directive.artifactSpecification)
        : undefined,
    note: directive.note.slice(0, 120),
    speech:
      mechanisms.communication && directive.speech ? normalizeSpeech(directive.speech) : undefined,
  };
  const tile = tileAt(state, agent.x, agent.y);
  const heard = agent.heardMessages.at(-1);
  updateAgentScript(
    agent,
    state.actionLibrary,
    decisionTick,
    `${tile.terrain}; energy ${Math.round(agent.energy * 100)}%; ${agent.artifactsTouched} artifact contacts${heard ? `; heard ${heard.fromId}: “${heard.text}”` : ""}`,
  );
  agent.scriptCursor = 0;
  agent.failedPrimitiveStreak = 0;
  agent.lastDecisionTick = decisionTick;
  agent.nextDecisionTick = decisionTick + interval * holdMacroturns;
  state.llm.holdSkipsScheduled += holdMacroturns - 1;
  if (agent.directive.speech) deliverSpeech(state, agent.id, agent.directive.speech, decisionTick);
  addEvent(
    state,
    "decision",
    `${agent.name} chose ${committedGoal}: ${directive.note.slice(0, 58)}`,
    agent.x,
    agent.y,
    decisionTick,
  );
  return true;
}

export function recordFailedDecision(
  state: WorldState,
  agentId: string,
  decisionTick: number,
  reason: string,
  interval = MODEL_MACROTURN_INTERVAL_TICKS,
): boolean {
  const agent = state.agents.find((candidate) => candidate.id === agentId);
  if (!agent || agent.nextDecisionTick !== decisionTick) return false;
  agent.lastDecisionTick = decisionTick;
  agent.nextDecisionTick = decisionTick + interval;
  addEvent(
    state,
    "failure",
    `${agent.name} kept ${agent.script.actionId}: ${reason.slice(0, 72)}`,
    agent.x,
    agent.y,
    decisionTick,
  );
  return true;
}

export function decisionObservation(state: WorldState, agent: Agent): Record<string, unknown> {
  const tile = tileAt(state, agent.x, agent.y);
  const mechanisms = mechanismsForCondition(state.interactionCondition);
  const visibleArtifacts = state.artifacts
    .filter((artifact) => distanceSquared(agent, artifact) <= 36)
    .slice(0, 5)
    .map((artifact) => ({
      id: artifact.id,
      material: artifact.material,
      performance: Number(artifact.performance.toFixed(2)),
      generation: artifact.generation,
      action: artifact.controller.action,
      process: artifact.process,
      stationId: artifact.stationId,
      distance: Number(Math.sqrt(distanceSquared(agent, artifact)).toFixed(1)),
    }));
  return {
    tick: state.tick,
    interactionCondition: state.interactionCondition,
    availableMechanisms: mechanisms,
    agent: { id: agent.id, name: agent.name },
    position: { x: agent.x, y: agent.y },
    localTerrain: tile.terrain,
    localMoisture: Number(tile.moisture.toFixed(2)),
    localContamination: Number(tile.contamination.toFixed(2)),
    energy: Number(agent.energy.toFixed(2)),
    curiosity: Number(agent.curiosity.toFixed(2)),
    creativeSessionEligible:
      mechanisms.skillLibrary &&
      !agent.craftingTarget &&
      agent.curiosity >= CREATIVE_CURIOSITY_THRESHOLD &&
      state.tick - agent.lastCreativeTick >= CREATIVE_SESSION_COOLDOWN_TICKS,
    inventory: Object.fromEntries(
      Object.entries(agent.inventory).map(([key, value]) => [key, Number(value.toFixed(1))]),
    ),
    materialPurposes: agent.materialPurposes,
    craftingTarget: agent.craftingTarget,
    visibleArtifacts,
    knownStations: state.stations.filter((station) => distanceSquared(agent, station) <= 100),
    previousPlan: agent.directive,
    operatingFiles: agent.documents,
    heardSpeech: mechanisms.communication ? agent.heardMessages.slice(-4) : [],
    currentScript: agent.script,
    availableActions: state.actionLibrary
      .filter(
        (action) =>
          agent.knownActionIds.includes(action.id) && (mechanisms.skillLibrary || !action.recipe),
      )
      .slice(-12)
      .map(({ id, name, icon, algorithm, program }) => ({ id, name, icon, algorithm, program })),
    craftableActions: mechanisms.skillLibrary
      ? state.actionLibrary
          .filter((action) => action.recipe && !agent.knownActionIds.includes(action.id))
          .slice(-12)
          .map(({ id, name, icon, recipe }) => ({ id, name, icon, recipe }))
      : [],
  };
}

export function balancedPortfolioScore(coverage: readonly number[]): number {
  if (!coverage.length) return 0;
  const mean = coverage.reduce((total, value) => total + value, 0) / coverage.length;
  if (mean <= 0) return 0;
  const balance = Math.min(...coverage) / mean;
  return mean * (0.5 + 0.5 * balance);
}

export function realizedPortfolioScore(state: WorldState, smoothed = true): number {
  const serviceCoverage = controllerActions.map((action) =>
    state.artifacts
      .filter((artifact) => artifact.health > 0.1 && artifact.controller.action === action)
      .reduce(
        (best, artifact) =>
          Math.max(best, smoothed ? (artifact.serviceEma ?? 0) : (artifact.lastService ?? 0)),
        0,
      ),
  );
  return balancedPortfolioScore(serviceCoverage);
}

export function calculateMetrics(state: WorldState): WorldMetrics {
  const validated = state.artifacts.filter(
    (artifact) => artifact.validated && artifact.health > 0.1,
  );
  const maxDepth = state.artifacts.reduce(
    (maximum, artifact) => Math.max(maximum, artifact.generation),
    0,
  );
  const centered = state.agents.filter((agent) => {
    const artifact = nearest(agent, state.artifacts);
    return artifact ? isArtifactContact(agent, artifact) : false;
  }).length;

  const reused = state.artifacts.filter((artifact) => artifact.adopters.length > 0).length;
  const pathLength = state.agents.reduce((total, agent) => total + agent.trajectory.pathLength, 0);
  const regionsVisited = state.agents.reduce(
    (total, agent) => total + agent.trajectory.regionsVisited.length,
    0,
  );
  const contactTicks = state.agents.reduce(
    (total, agent) => total + agent.trajectory.artifactContactTicks,
    0,
  );
  const observedTicks = state.agents.reduce(
    (total, agent) => total + agent.trajectory.observedTicks,
    0,
  );
  const occupancy = new Map<string, number>();
  for (const agent of state.agents) {
    const region = trajectoryRegion(agent);
    occupancy.set(region, (occupancy.get(region) ?? 0) + 1);
  }
  const entropy = state.agents.length
    ? [...occupancy.values()].reduce((total, count) => {
        const probability = count / state.agents.length;
        return total - probability * Math.log(probability);
      }, 0)
    : 0;
  const maximumEntropy = Math.log(Math.min(100, Math.max(1, state.agents.length)));
  const fluxTotals = state.artifacts.reduce(
    (totals, artifact) => ({
      waterCollected: totals.waterCollected + (artifact.flux?.waterCollected ?? 0),
      contaminationRemoved:
        totals.contaminationRemoved + (artifact.flux?.contaminationRemoved ?? 0),
      reserveConsumed: totals.reserveConsumed + (artifact.flux?.reserveConsumed ?? 0),
      maintenanceInput: totals.maintenanceInput + (artifact.flux?.maintenanceInput ?? 0),
    }),
    { waterCollected: 0, contaminationRemoved: 0, reserveConsumed: 0, maintenanceInput: 0 },
  );
  return {
    activeAgents: state.agents.filter((agent) => agent.energy > 0).length,
    artifacts: state.artifacts.length,
    bestArtifactPerformance: state.artifacts
      .filter((artifact) => artifact.health > 0.1)
      .reduce((best, artifact) => Math.max(best, artifact.performance), 0),
    discoveryFrontierPerformance: state.discoveryFrontierPerformance,
    discoveryFrontierAuc: state.discoveryFrontierTrackedTicks
      ? Math.min(
          state.discoveryFrontierPerformance,
          state.discoveryFrontierArea / state.discoveryFrontierTrackedTicks,
        )
      : 0,
    validatedInventions: validated.length,
    forkDepth: maxDepth,
    artifactCenteredFraction: state.agents.length ? centered / state.agents.length : 0,
    portfolioResilience: realizedPortfolioScore(state),
    physicalReuseFraction: state.artifacts.length ? reused / state.artifacts.length : 0,
    openRouterCalls: state.llm.totalCalls,
    openRouterCost: state.llm.totalCost,
    meanPathLength: state.agents.length ? pathLength / state.agents.length : 0,
    meanRegionsVisited: state.agents.length ? regionsVisited / state.agents.length : 0,
    artifactContactRate: observedTicks ? contactTicks / observedTicks : 0,
    spatialEntropy: maximumEntropy ? entropy / maximumEntropy : 0,
    operationalWaterCollected: fluxTotals.waterCollected,
    operationalContaminationRemoved: fluxTotals.contaminationRemoved,
    operationalReserveConsumed: fluxTotals.reserveConsumed,
    maintenanceMaterialInput: fluxTotals.maintenanceInput,
  };
}

export function publicSnapshot(
  state: WorldState,
  openRouterEnabled: boolean,
  model = "openrouter/free",
  nullclawPolicy = true,
): PublicWorldSnapshot {
  state.metrics = calculateMetrics(state);
  const { occupancy, ...rest } = state;
  return {
    ...structuredClone(rest),
    heat: encodeOccupancyHeat(occupancy),
    diary: [],
    engine: {
      mode: openRouterEnabled ? "openrouter-assisted" : "deterministic",
      model,
      nullclawPolicy,
      sandbox: "nullclaw-wasm-dsl",
    },
  };
}

/** Manual action choices available while piloting a bot in a local sandbox fork. */
export type ManualActionKind = "gather" | "build" | "inspect" | "repair" | "scan" | "speak";

/** Deterministic result reported back to the player's visor HUD after a manual action. */
export interface IManualActionOutcome {
  ok: boolean;
  kind: ManualActionKind;
  message: string;
}

/**
 * Hydrate an independent local `WorldState` from a `PublicWorldSnapshot` so a
 * viewer can possess and pilot any bot without mutating the persistent world.
 */
export function hydrateWorldFromSnapshot(snapshot: PublicWorldSnapshot): WorldState {
  const { heat: _heat, diary: _diary, engine: _engine, ...rest } = snapshot;
  const cloned = structuredClone(rest);
  const world: WorldState = {
    ...cloned,
    occupancy: emptyOccupancy(snapshot.tick),
  };
  return ensureAgentOperatingSystem(world);
}

/**
 * Move a possessed bot to wrapped grid tile `(x, y)` inside a local sandbox
 * world and update its trajectory trail and visited regions.
 */
export function movePossessedAgent(
  state: WorldState,
  agentId: string,
  x: number,
  y: number,
): boolean {
  const agent = state.agents.find((candidate) => candidate.id === agentId);
  if (!agent) return false;
  const nextX = wrap(Math.floor(x), WORLD_WIDTH);
  const nextY = wrap(Math.floor(y), WORLD_HEIGHT);
  if (nextX === agent.x && nextY === agent.y) return false;
  agent.x = nextX;
  agent.y = nextY;
  agent.mode = "surveying";
  recordTrail(agent, state);
  return true;
}

/**
 * Execute one real deterministic simulator action for a possessed bot in a
 * local sandbox world, returning a human-readable outcome for the visor HUD.
 */
export function executeManualAction(
  state: WorldState,
  agentId: string,
  kind: ManualActionKind,
  options: { speech?: string; controllerAction?: ControllerAction } = {},
): IManualActionOutcome {
  const agent = state.agents.find((candidate) => candidate.id === agentId);
  if (!agent) return { ok: false, kind, message: `Agent ${agentId} not found.` };
  const rng = new Rng(state.rngState);
  const tile = tileAt(state, agent.x, agent.y);

  let ok = false;
  let message = "";

  if (kind === "scan") {
    const mat = materialForTerrain[tile.terrain];
    agent.mode = "surveying";
    agent.script.lastResult = `scanned ${tile.terrain}`;
    ok = true;
    message = `${tile.terrain.toUpperCase()} (${agent.x}, ${agent.y}) · ${mat ? `${mat.toUpperCase()} ` : ""}RICHNESS ${Math.round(tile.richness * 100)}% · MOISTURE ${Math.round(tile.moisture * 100)}% · CONTAM ${Math.round(tile.contamination * 100)}%`;
  } else if (kind === "gather") {
    const mat = materialForTerrain[tile.terrain];
    if (!mat) {
      message = `Nothing to gather on ${tile.terrain.toUpperCase()} — move to tidal, fungus, mineral, cellulose, or chitin.`;
    } else if (tile.richness < 0.08) {
      message = `${mat.toUpperCase()} seam depleted here (${Math.round(tile.richness * 100)}% richness).`;
    } else {
      const before = agent.inventory[mat];
      ok = gather(agent, state, rng);
      if (ok) {
        const gained = Math.max(0, agent.inventory[mat] - before);
        agent.script.lastResult = `gathered ${gained.toFixed(2)} ${mat}`;
        message = `Gathered +${gained.toFixed(2)} ${mat.toUpperCase()} (now ${agent.inventory[mat].toFixed(1)}).`;
      } else {
        message = `${mat.toUpperCase()} stock is already full (${agent.inventory[mat].toFixed(1)} / ${stockTarget(mat, agent.energy)}).`;
      }
    }
  } else if (kind === "build") {
    if (options.controllerAction) agent.directive.controllerAction = options.controllerAction;
    const mat = canBuild(agent);
    if (!mat) {
      message = `Need ≥ 5 of one material and ≥ 1.5 water to build (water: ${agent.inventory.water.toFixed(1)}).`;
    } else {
      const station = nearestProcessingStation(agent, state, mat);
      if (!station || distanceSquared(agent, station) > PROCESSING_RADIUS_SQUARED) {
        message = station
          ? `Move closer to the ${station.kind.toUpperCase()} station at (${station.x}, ${station.y}) to build with ${mat.toUpperCase()}.`
          : `No matching processing station for ${mat.toUpperCase()}.`;
      } else if (isBuildBlockedAtStation(agent, state, station.id)) {
        message = `Station ${station.kind.toUpperCase()} already holds your unadopted artifact — wait for adoption or pick another station.`;
      } else {
        const countBefore = state.artifacts.length;
        ok = build(agent, state, rng);
        const built = state.artifacts.at(-1);
        message =
          ok && built
            ? `${built.parentId ? "Forked" : "Built"} ${built.name} (${built.material.toUpperCase()} · gen ${built.generation}) at ${station.kind.toUpperCase()}!`
            : countBefore === state.artifacts.length
              ? "Build preconditions failed."
              : "Artifact constructed.";
      }
    }
  } else if (kind === "inspect") {
    const target = nearest(agent, state.artifacts);
    if (!target || distanceSquared(agent, target) > 5) {
      message = "No artifact within 2.2 tiles to inspect.";
    } else {
      ok = inspectOrMaintain(agent, state, rng, false);
      message = ok
        ? `Inspected ${target.name} (gen ${target.generation} · ${Math.round(target.health * 100)}% HP · ${target.controller.action}).`
        : "Inspection failed.";
    }
  } else if (kind === "repair") {
    const target = nearest(agent, state.artifacts);
    if (!target || distanceSquared(agent, target) > 5) {
      message = "No artifact within 2.2 tiles to repair.";
    } else if (agent.inventory.water < 0.2) {
      message = `Need ≥ 0.2 water to repair ${target.name} (carrying ${agent.inventory.water.toFixed(1)}).`;
    } else {
      ok = inspectOrMaintain(agent, state, rng, true);
      message = ok
        ? `Repaired ${target.name} (+5.5% HP → ${Math.round(target.health * 100)}%, -0.2 water).`
        : "Repair failed.";
    }
  } else if (kind === "speak") {
    const raw = options.speech?.trim() || localSpeech(state, agent);
    ok = deliverSpeech(state, agent.id, raw);
    message = ok
      ? `Broadcast to nearest bot: "${agent.lastSpeech ?? raw}"`
      : "No bot within 8 tiles to hear your broadcast.";
  }

  if (ok) {
    agent.energy = Math.max(0.05, agent.energy - 0.0012);
    sustainFromCarriedWater(agent);
  }
  state.rngState = rng.snapshot;
  state.metrics = calculateMetrics(state);
  return { ok, kind, message };
}
