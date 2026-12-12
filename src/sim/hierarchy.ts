import { Rng } from "./rng";
import type { WorldState } from "./types";

// Observer-only measurement. Nothing here is read by the engine, decision
// observations, or model prompts: bots never see their own rank.

export type DeferenceRelation = "adopt" | "inspect" | "maintain" | "fork" | "lineage" | "learn";
export type DeferenceChannel = "artifacts" | "skills";

/**
 * One measured act: `fromId` acted on work that `toId` made. Costly acts weigh
 * more: forking builds a new artifact on an inherited controller, and learning
 * spends two gathered materials to reproduce an authored skill.
 */
export const DEFERENCE_WEIGHTS: Readonly<Record<DeferenceRelation, number>> = {
  adopt: 1,
  inspect: 1,
  maintain: 1,
  fork: 3,
  lineage: 1,
  learn: 3,
};

export const HIERARCHY_DAMPING = 0.85;
export const HIERARCHY_MIN_EDGES = 10;
export const HIERARCHY_MIN_TRIADS = 5;
export const HIERARCHY_NULL_SAMPLES = 100;
export const HIERARCHY_SNAPSHOT_INTERVAL_TICKS = 600;
export const HIERARCHY_MAX_SNAPSHOTS = 720;
export const HIERARCHY_NULL_MODEL_VERSION = "item-authorship-shuffle" as const;

const AGENT_ID = /^A\d{3}$/u;
const TIE_EPSILON = 1e-9;

/** Removed artifacts from `world.fossils`; any missing list simply adds no acts. */
export interface HierarchyFossilArtifact {
  id: string;
  creatorId?: string;
  parentId?: string;
  generation?: number;
  authors?: string[];
  adopters?: string[];
  serviceInspectedBy?: string[];
  contributors?: string[];
}

/** Extinct skills from `world.fossils`; `knowerIds` are agents who knew and forgot it. */
export interface HierarchyFossilSkill {
  id: string;
  authorId?: string;
  knowerIds?: string[];
}

export interface HierarchyFossils {
  artifacts?: HierarchyFossilArtifact[];
  skills?: HierarchyFossilSkill[];
}

export interface DeferenceAct {
  relation: DeferenceRelation;
  sourceId: string;
  /** Work unit whose authorship triggered this act (defaults to `sourceId`). */
  itemId?: string;
  fromId: string;
  toId: string;
  weight: number;
}

export interface DeferenceEdge {
  fromId: string;
  toId: string;
  weight: number;
}

/** Weighted dyadic reciprocity summary over directed bot-to-bot edges. */
export interface IReciprocitySummary {
  /** Fraction of total deference weight matched by reverse deference between the same pair. */
  reciprocity: number;
  /** Unordered bot pairs with nonzero deference in both directions. */
  mutualPairs: number;
  /** Unordered bot pairs with nonzero deference in at least one direction. */
  directedPairs: number;
}

/** Per-channel prestige breakdown for a single agent. */
export interface IAgentChannelPrestige {
  artifacts: number;
  skills: number;
  artifactsWeight: number;
  skillsWeight: number;
  artifactsRank?: number;
  skillsRank?: number;
}

export interface RankedAgent {
  id: string;
  name: string;
  color: number;
  /** Assigned only when the population metric has enough edges and this bot received deference. */
  rank?: number;
  /** PageRank share times population: 1 is an equal share. */
  prestige: number;
  /** Separate PageRank prestige and rank within physical artifacts vs learned skills. */
  channelPrestige: IAgentChannelPrestige;
  received: Record<DeferenceRelation, number> & { weight: number; deferrers: number };
  given: { weight: number; targets: number };
  authored: {
    artifacts: number;
    skills: number;
    skillUses: number;
    fossilArtifacts: number;
    fossilSkills: number;
  };
  activity: { builds: number; crafts: number; discoveries: number; artifactsTouched: number };
  /** Shown for context and excluded from prestige. */
  speech: { delivered: number; heardBy: number };
  topDeferrers: Array<{ id: string; weight: number }>;
}

export interface HierarchyNullModel {
  samples: number;
  seed: number;
  /** Indivisible authored work units shuffled across bots in each sample. */
  items: number;
  giniMean: number;
  giniP95: number;
  giniPValue: number;
  topDecileMean: number;
  topDecileP95: number;
  topDecilePValue: number;
  exceedsChance: boolean;
  transitivityMean?: number;
  transitivityP95?: number;
  transitivityPValue?: number;
  transitivityExceedsChance?: boolean;
}

/** Independent hierarchy metrics for either the physical artifact or learned skill channel. */
export interface IHierarchyChannelMetrics {
  channel: DeferenceChannel;
  acts: number;
  edges: number;
  weight: number;
  weightShare: number;
  prestigeFloor: number;
  deferringAgents: number;
  deferredToAgents: number;
  reciprocity?: number;
  mutualPairs: number;
  directedPairs: number;
  prestigeGini?: number;
  topDecileShare?: number;
  nullModel?: HierarchyNullModel;
  transitivity?: number;
  completeTriads: number;
  transitiveTriads: number;
  leaders: Array<{ id: string; prestige: number; weight: number }>;
  insufficient: { concentration?: string; transitivity?: string };
}

export interface HierarchyMetrics {
  agents: number;
  deferenceActs: number;
  deferenceEdges: number;
  deferenceWeight: number;
  /** Prestige of a bot nobody defers to; concentration metrics use prestige above it. */
  prestigeFloor: number;
  deferringAgents: number;
  deferredToAgents: number;
  /** Weighted dyadic reciprocity in [0, 1]; 0 = strictly one-way, 1 = fully mutual. */
  reciprocity?: number;
  mutualPairs: number;
  directedPairs: number;
  prestigeGini?: number;
  topDecileShare?: number;
  nullModel?: HierarchyNullModel;
  transitivity?: number;
  completeTriads: number;
  transitiveTriads: number;
  artifacts: number;
  forkedArtifacts: number;
  lineageMaxGeneration?: number;
  lineageMeanGeneration?: number;
  fossilArtifacts: number;
  fossilSkills: number;
  channels: Record<DeferenceChannel, IHierarchyChannelMetrics>;
  insufficient: { concentration?: string; transitivity?: string; lineage?: string };
}

export interface HierarchyReport {
  tick: number;
  seed: number;
  agents: RankedAgent[];
  metrics: HierarchyMetrics;
  method: {
    measure: "pagerank";
    damping: number;
    weights: Readonly<Record<DeferenceRelation, number>>;
    minEdges: number;
    minTriads: number;
    nullModel: typeof HIERARCHY_NULL_MODEL_VERSION;
    speechCounted: false;
  };
}

export interface HierarchyHistoryPoint {
  tick: number;
  createdAt: number;
  kind: "baseline" | "interval";
  deferenceEdges: number;
  deferenceWeight: number;
  prestigeGini?: number;
  topDecileShare?: number;
  nullGiniP95?: number;
  nullTopDecileP95?: number;
  exceedsChance?: boolean;
  transitivity?: number;
  nullTransitivityP95?: number;
  reciprocity?: number;
  completeTriads: number;
  lineageMaxGeneration?: number;
  artifactGini?: number;
  artifactNullGiniP95?: number;
  artifactExceedsChance?: boolean;
  artifactReciprocity?: number;
  skillGini?: number;
  skillNullGiniP95?: number;
  nullModelVersion?: typeof HIERARCHY_NULL_MODEL_VERSION;
  leaders: Array<{ id: string; prestige: number }>;
}

export interface HierarchyHistory {
  intervalTicks: number;
  maxPoints: number;
  startedTick?: number;
  points: HierarchyHistoryPoint[];
}

export interface HierarchyApiResponse {
  current: HierarchyReport;
  history: HierarchyHistory;
}

interface ILineageRecord {
  id: string;
  creatorId?: string;
  parentId?: string;
  generation?: number;
  authors?: string[];
  adopters?: string[];
  serviceInspectedBy?: string[];
  contributors?: string[];
}

interface IPageRankWorkspace {
  outWeight: Float64Array;
  rank: Float64Array;
  next: Float64Array;
  share: Float64Array;
}

interface ITriadWorkspace {
  weights: Float64Array;
  dom: Int8Array;
  adj: Int32Array;
  adjLen: Int32Array;
}

function ids(values: readonly string[] | undefined): string[] {
  return Array.isArray(values) ? values.filter((value) => typeof value === "string") : [];
}

function creatorOf(record: ILineageRecord): string | undefined {
  return record.creatorId ?? ids(record.authors).at(-1);
}

/**
 * Trace up the `parentId` chain from `startParentId` to locate the ancestor
 * artifact created by `authorId`, if that ancestor still exists in live or
 * fossil records.
 */
function findAncestorArtifactId(
  records: ReadonlyMap<string, ILineageRecord>,
  startParentId: string | undefined,
  authorId: string,
): string | undefined {
  let cursor = startParentId;
  const visited = new Set<string>();
  while (cursor && !visited.has(cursor)) {
    visited.add(cursor);
    const parent = records.get(cursor);
    if (!parent) return undefined;
    if (creatorOf(parent) === authorId) return parent.id;
    cursor = parent.parentId;
  }
  return undefined;
}

/**
 * Extract every measurable deference act from live artifacts, live skills,
 * and fossils of pruned ones, so pruning never erases a creator's history.
 * Live artifacts win over fossils with the same id.
 */
export function collectDeferenceActs(
  world: WorldState,
  fossils: HierarchyFossils = world.fossils ?? {},
): DeferenceAct[] {
  const agentIds = new Set(world.agents.map((agent) => agent.id));
  const valid = (id: string | undefined): id is string =>
    typeof id === "string" && AGENT_ID.test(id) && agentIds.has(id);
  const acts = new Map<string, DeferenceAct>();
  const add = (
    relation: DeferenceRelation,
    sourceId: string,
    fromId: string,
    toId?: string,
    itemId?: string,
  ) => {
    if (!valid(fromId) || !valid(toId) || fromId === toId) return;
    const key = `${relation}|${sourceId}|${fromId}|${toId}`;
    if (!acts.has(key)) {
      acts.set(key, {
        relation,
        sourceId,
        ...(itemId !== undefined && itemId !== sourceId ? { itemId } : {}),
        fromId,
        toId,
        weight: DEFERENCE_WEIGHTS[relation],
      });
    }
  };

  const records = new Map<string, ILineageRecord>();
  for (const fossil of fossils.artifacts ?? []) if (fossil?.id) records.set(fossil.id, fossil);
  for (const artifact of world.artifacts) records.set(artifact.id, artifact);

  for (const record of records.values()) {
    const creator = creatorOf(record);
    if (!valid(creator)) continue;
    for (const id of ids(record.adopters)) add("adopt", record.id, id, creator, record.id);
    for (const id of ids(record.serviceInspectedBy))
      add("inspect", record.id, id, creator, record.id);
    for (const id of ids(record.contributors)) add("maintain", record.id, id, creator, record.id);
    const authors = ids(record.authors);
    let parentCreator: string | undefined;
    if (record.parentId) {
      const parent = records.get(record.parentId);
      // A retired parent leaves its creator as the author just before this one.
      parentCreator = parent
        ? creatorOf(parent)
        : authors.at(-1) === creator
          ? authors.at(-2)
          : undefined;
      add("fork", record.id, creator, parentCreator, record.parentId);
    }
    for (const author of authors) {
      if (author === parentCreator) continue;
      const ancestorItemId = findAncestorArtifactId(records, record.parentId, author) ?? record.id;
      add("lineage", record.id, creator, author, ancestorItemId);
    }
  }

  const learners = new Map<string, Set<string>>();
  for (const agent of world.agents) {
    for (const actionId of ids(agent.knownActionIds)) {
      const known = learners.get(actionId) ?? new Set<string>();
      known.add(agent.id);
      learners.set(actionId, known);
    }
  }
  // Each record credits its own author, so a rediscovered skill id never
  // moves an extinct author's learners to the rediscoverer.
  for (const fossil of fossils.skills ?? []) {
    if (fossil?.id)
      for (const knower of ids(fossil.knowerIds))
        add("learn", fossil.id, knower, fossil.authorId, fossil.id);
  }
  for (const action of world.actionLibrary) {
    for (const learner of [...(learners.get(action.id) ?? []), ...ids(action.forgottenBy)])
      add("learn", action.id, learner, action.authorId, action.id);
  }

  return [...acts.values()].sort(
    (first, second) =>
      first.fromId.localeCompare(second.fromId) ||
      first.toId.localeCompare(second.toId) ||
      first.relation.localeCompare(second.relation) ||
      first.sourceId.localeCompare(second.sourceId),
  );
}

/** Aggregate parallel deference acts into one weighted directed edge per `(fromId, toId)`. */
export function aggregateEdges(acts: readonly DeferenceAct[]): DeferenceEdge[] {
  const edges = new Map<string, DeferenceEdge>();
  for (const act of acts) {
    const key = `${act.fromId}>${act.toId}`;
    const edge = edges.get(key);
    if (edge) edge.weight += act.weight;
    else edges.set(key, { fromId: act.fromId, toId: act.toId, weight: act.weight });
  }
  return [...edges.values()];
}

function createPageRankWorkspace(n: number): IPageRankWorkspace {
  return {
    outWeight: new Float64Array(n),
    rank: new Float64Array(n),
    next: new Float64Array(n),
    share: new Float64Array(n),
  };
}

function createTriadWorkspace(n: number): ITriadWorkspace {
  return {
    weights: new Float64Array(n * n),
    dom: new Int8Array(n * n),
    adj: new Int32Array(n * n),
    adjLen: new Int32Array(n),
  };
}

/**
 * Allocation-free weighted PageRank over pre-indexed edges. Precomputes each
 * node's outgoing share `(damping * rank[from]) / outWeight[from]` once per
 * iteration so inner edge loops perform only multiply-add operations.
 */
function runPageRankIndexed(
  n: number,
  fromIdx: Int32Array,
  toIdx: Int32Array,
  edgeWeight: Float64Array,
  edgeCount: number,
  damping: number,
  workspace: IPageRankWorkspace,
): { ranks: Float64Array; floor: number } {
  if (n === 0) return { ranks: new Float64Array(0), floor: 0 };
  const { outWeight, share } = workspace;
  let rank = workspace.rank;
  let next = workspace.next;
  outWeight.fill(0);
  for (let i = 0; i < edgeCount; i += 1) {
    const from = fromIdx[i]!;
    const to = toIdx[i]!;
    const weight = edgeWeight[i]!;
    if (from === to || !(weight > 0)) continue;
    outWeight[from] = outWeight[from]! + weight;
  }

  const uniform = 1 / n;
  rank.fill(uniform);
  let floor = uniform;
  for (let iteration = 0; iteration < 200; iteration += 1) {
    let danglingMass = 0;
    for (let node = 0; node < n; node += 1) {
      const out = outWeight[node]!;
      if (out === 0) {
        danglingMass += rank[node]!;
        share[node] = 0;
      } else {
        share[node] = (damping * rank[node]!) / out;
      }
    }
    floor = (1 - damping) / n + (damping * danglingMass) / n;
    next.fill(floor);
    for (let i = 0; i < edgeCount; i += 1) {
      const from = fromIdx[i]!;
      const to = toIdx[i]!;
      next[to] = next[to]! + share[from]! * edgeWeight[i]!;
    }
    let delta = 0;
    for (let node = 0; node < n; node += 1) delta += Math.abs(next[node]! - rank[node]!);
    const swap = rank;
    rank = next;
    next = swap;
    if (delta < 1e-10) break;
  }
  workspace.rank = rank;
  workspace.next = next;
  return { ranks: rank, floor };
}

/**
 * Weighted PageRank; bots that defer to nobody spread their share evenly.
 * `floor` is the share every bot gets with no incoming deference.
 */
export function pageRank(
  nodeIds: readonly string[],
  edges: readonly DeferenceEdge[],
  damping = HIERARCHY_DAMPING,
): { ranks: number[]; floor: number } {
  const n = nodeIds.length;
  if (n === 0) return { ranks: [], floor: 0 };
  const index = new Map(nodeIds.map((id, position) => [id, position]));
  const fromIdx = new Int32Array(edges.length);
  const toIdx = new Int32Array(edges.length);
  const weights = new Float64Array(edges.length);
  let count = 0;
  for (const edge of edges) {
    const from = index.get(edge.fromId);
    const to = index.get(edge.toId);
    if (from === undefined || to === undefined || from === to || !(edge.weight > 0)) continue;
    fromIdx[count] = from;
    toIdx[count] = to;
    weights[count] = edge.weight;
    count += 1;
  }
  const workspace = createPageRankWorkspace(n);
  const result = runPageRankIndexed(n, fromIdx, toIdx, weights, count, damping, workspace);
  return { ranks: Array.from(result.ranks), floor: result.floor };
}

/**
 * Prestige above the floor, in equal-share units. Concentration is measured on
 * this: raw PageRank gives every bot the same floor, which hides whether
 * deference converges on one bot or scatters across many.
 */
export function earnedPrestige({
  ranks,
  floor,
}: {
  ranks: ArrayLike<number>;
  floor: number;
}): number[] {
  const n = ranks.length;
  const out: number[] = [];
  for (let i = 0; i < n; i += 1) out.push(Math.max(0, ranks[i]! - floor) * n);
  return out;
}

/** Gini coefficient in `[0, 1]` over non-negative finite values. */
export function gini(values: readonly number[]): number | undefined {
  const sorted = values
    .filter((value) => Number.isFinite(value) && value >= 0)
    .sort((a, b) => a - b);
  const total = sorted.reduce((sum, value) => sum + value, 0);
  if (sorted.length < 2 || total <= 0) return undefined;
  let weighted = 0;
  for (let position = 0; position < sorted.length; position += 1) {
    weighted += (position + 1) * sorted[position]!;
  }
  const n = sorted.length;
  return Math.max(0, (2 * weighted) / (n * total) - (n + 1) / n);
}

/** Share of total mass held by the top decile (at least 1 element). */
export function topDecileShare(values: readonly number[]): number | undefined {
  const total = values.reduce((sum, value) => sum + value, 0);
  if (values.length < 2 || total <= 0) return undefined;
  const top = Math.max(1, Math.ceil(values.length * 0.1));
  return (
    [...values]
      .sort((a, b) => b - a)
      .slice(0, top)
      .reduce((sum, value) => sum + value, 0) / total
  );
}

/**
 * Weighted dyadic reciprocity: fraction of total deference weight matched by
 * reverse deference between the same pair of bots. `0` means strictly one-way
 * links; `1` means completely symmetric mutual peer exchange.
 */
export function weightedReciprocity(
  nodeIds: readonly string[],
  edges: readonly DeferenceEdge[],
): IReciprocitySummary {
  const n = nodeIds.length;
  if (n < 2 || edges.length === 0) return { reciprocity: 0, mutualPairs: 0, directedPairs: 0 };
  const index = new Map(nodeIds.map((id, position) => [id, position]));
  const weights = new Float64Array(n * n);
  for (const edge of edges) {
    const from = index.get(edge.fromId);
    const to = index.get(edge.toId);
    if (from === undefined || to === undefined || from === to || !(edge.weight > 0)) continue;
    weights[from * n + to] = weights[from * n + to]! + edge.weight;
  }
  let totalWeight = 0;
  let reciprocatedWeight = 0;
  let mutualPairs = 0;
  let directedPairs = 0;
  for (let a = 0; a < n; a += 1) {
    const rowA = a * n;
    for (let b = a + 1; b < n; b += 1) {
      const ab = weights[rowA + b]!;
      const ba = weights[b * n + a]!;
      if (ab <= 0 && ba <= 0) continue;
      directedPairs += 1;
      totalWeight += ab + ba;
      if (ab > 0 && ba > 0) {
        mutualPairs += 1;
        reciprocatedWeight += 2 * Math.min(ab, ba);
      }
    }
  }
  return {
    reciprocity: totalWeight > 0 ? reciprocatedWeight / totalWeight : 0,
    mutualPairs,
    directedPairs,
  };
}

/**
 * Allocation-free flat-matrix triad transitivity over a populated `n x n`
 * directed weight matrix `workspace.weights`.
 */
function runTriadTransitivityFromMatrix(
  n: number,
  workspace: ITriadWorkspace,
): { value?: number; complete: number; transitive: number } {
  if (n < 3) return { value: undefined, complete: 0, transitive: 0 };
  const { weights, dom, adj, adjLen } = workspace;
  dom.fill(0);
  adjLen.fill(0);
  for (let a = 0; a < n; a += 1) {
    const rowA = a * n;
    for (let b = a + 1; b < n; b += 1) {
      // Positive net means `a` dominates `b` (`b` defers to `a` more than `a` to `b`).
      const net = weights[b * n + a]! - weights[rowA + b]!;
      if (Math.abs(net) < TIE_EPSILON) continue;
      const sign = net > 0 ? 1 : -1;
      dom[rowA + b] = sign;
      dom[b * n + a] = -sign;
      // Store only higher-index neighbors so every triad (a < b < c) is visited once.
      adj[rowA + adjLen[a]!] = b;
      adjLen[a] = adjLen[a]! + 1;
    }
  }

  let complete = 0;
  let transitive = 0;
  for (let a = 0; a < n; a += 1) {
    const len = adjLen[a]!;
    if (len < 2) continue;
    const rowA = a * n;
    for (let first = 0; first < len; first += 1) {
      const b = adj[rowA + first]!;
      const ab = dom[rowA + b]!;
      const rowB = b * n;
      for (let second = first + 1; second < len; second += 1) {
        const c = adj[rowA + second]!;
        const bc = dom[rowB + c]!;
        if (bc === 0) continue;
        complete += 1;
        const ac = dom[rowA + c]!;
        // Among resolved triads, only (a>b>c>a) and (a<b<c<a) are cyclic:
        // both satisfy `ab === bc && ac === -ab`.
        if (!(ab === bc && ac === -ab)) transitive += 1;
      }
    }
  }
  return {
    value: complete >= HIERARCHY_MIN_TRIADS ? 4 * (transitive / complete - 0.75) : undefined,
    complete,
    transitive,
  };
}

/**
 * Allocation-free flat-matrix triad transitivity over indexed edges.
 * Bot `a` dominates `b` when `w(b -> a) > w(a -> b)` beyond `TIE_EPSILON`.
 */
function runTriadTransitivityIndexed(
  n: number,
  fromIdx: Int32Array,
  toIdx: Int32Array,
  edgeWeight: Float64Array,
  edgeCount: number,
  workspace: ITriadWorkspace,
): { value?: number; complete: number; transitive: number } {
  if (n < 3 || edgeCount === 0) return { value: undefined, complete: 0, transitive: 0 };
  const { weights } = workspace;
  weights.fill(0);
  for (let i = 0; i < edgeCount; i += 1) {
    const from = fromIdx[i]!;
    const to = toIdx[i]!;
    const weight = edgeWeight[i]!;
    if (from === to || !(weight > 0)) continue;
    weights[from * n + to] = weights[from * n + to]! + weight;
  }
  return runTriadTransitivityFromMatrix(n, workspace);
}

/**
 * Triad transitivity (Shizuka & McDonald 2012). Bot i dominates j when j
 * defers to i more than i defers to j. Among triads whose three pairs are all
 * resolved, P_t is the transitive fraction; t = 4(P_t - 0.75), so random
 * orientation scores 0 and a strict ladder scores 1.
 */
export function triadTransitivity(
  nodeIds: readonly string[],
  edges: readonly DeferenceEdge[],
): { value?: number; complete: number; transitive: number } {
  const n = nodeIds.length;
  if (n < 3 || edges.length === 0) return { value: undefined, complete: 0, transitive: 0 };
  const index = new Map(nodeIds.map((id, position) => [id, position]));
  const fromIdx = new Int32Array(edges.length);
  const toIdx = new Int32Array(edges.length);
  const weights = new Float64Array(edges.length);
  let count = 0;
  for (const edge of edges) {
    const from = index.get(edge.fromId);
    const to = index.get(edge.toId);
    if (from === undefined || to === undefined || from === to || !(edge.weight > 0)) continue;
    fromIdx[count] = from;
    toIdx[count] = to;
    weights[count] = edge.weight;
    count += 1;
  }
  return runTriadTransitivityIndexed(n, fromIdx, toIdx, weights, count, createTriadWorkspace(n));
}

function isDeferenceAct(value: DeferenceAct | DeferenceEdge): value is DeferenceAct {
  return "sourceId" in value;
}

/**
 * Item-authorship-preserving chance baseline (`item-authorship-shuffle`).
 *
 * Groups acts by indivisible authored work unit (one artifact or one skill and
 * its original owner), then assigns each work unit to a uniformly random bot
 * `samples` times while preserving every deferrer's acts on that work unit
 * (dropping self-acts when the shuffled owner acted on it). When raw
 * `DeferenceEdge[]` are passed without `sourceId`, each edge acts as one unit.
 *
 * Concentration exceeds chance when fewer than 5% of shuffles reach the
 * measured Gini (`p < 0.05`). When `observed.transitivity` is supplied, the
 * same shuffles also establish the transitivity chance ceiling.
 */
export function nullModelConcentration(
  nodeIds: readonly string[],
  actsOrEdges: readonly DeferenceAct[] | readonly DeferenceEdge[],
  observed: { gini: number; topDecile: number; transitivity?: number },
  seed: number,
  samples = HIERARCHY_NULL_SAMPLES,
): HierarchyNullModel {
  const n = nodeIds.length;
  if (n < 2 || samples <= 0) {
    return {
      samples: Math.max(0, samples),
      seed,
      items: 0,
      giniMean: 0,
      giniP95: 0,
      giniPValue: 1,
      topDecileMean: 0,
      topDecileP95: 0,
      topDecilePValue: 1,
      exceedsChance: false,
    };
  }
  const index = new Map(nodeIds.map((id, position) => [id, position]));
  const groups = new Map<string, Map<number, number>>();

  if (actsOrEdges.length > 0 && isDeferenceAct(actsOrEdges[0]!)) {
    for (const act of actsOrEdges as readonly DeferenceAct[]) {
      const from = index.get(act.fromId);
      const to = index.get(act.toId);
      if (from === undefined || to === undefined || from === to || !(act.weight > 0)) continue;
      const channel = act.relation === "learn" ? "s" : "a";
      const unit = act.itemId ?? act.sourceId;
      const key = `${channel}|${unit}|${act.toId}`;
      let byFrom = groups.get(key);
      if (!byFrom) {
        byFrom = new Map<number, number>();
        groups.set(key, byFrom);
      }
      byFrom.set(from, (byFrom.get(from) ?? 0) + act.weight);
    }
  } else {
    let edgeSeq = 0;
    for (const edge of actsOrEdges as readonly DeferenceEdge[]) {
      const from = index.get(edge.fromId);
      const to = index.get(edge.toId);
      if (from === undefined || to === undefined || from === to || !(edge.weight > 0)) continue;
      const byFrom = new Map<number, number>();
      byFrom.set(from, edge.weight);
      groups.set(`e|${edgeSeq}`, byFrom);
      edgeSeq += 1;
    }
  }

  const itemCount = groups.size;
  let totalEntries = 0;
  for (const byFrom of groups.values()) totalEntries += byFrom.size;

  const itemStarts = new Int32Array(itemCount + 1);
  const actFrom = new Int32Array(totalEntries);
  const actWeight = new Float64Array(totalEntries);
  let itemCursor = 0;
  let entryCursor = 0;
  for (const byFrom of groups.values()) {
    itemStarts[itemCursor] = entryCursor;
    for (const [from, weight] of byFrom) {
      actFrom[entryCursor] = from;
      actWeight[entryCursor] = weight;
      entryCursor += 1;
    }
    itemCursor += 1;
  }
  itemStarts[itemCount] = entryCursor;

  const rng = new Rng(seed);
  const pageRankWork = createPageRankWorkspace(n);
  const measureTransitivity = observed.transitivity !== undefined;
  const useDenseMatrix = n <= 256 && (measureTransitivity || totalEntries > n * n);
  const triadWork = measureTransitivity || useDenseMatrix ? createTriadWorkspace(n) : undefined;
  const maxEdges = useDenseMatrix ? n * n : totalEntries;
  const shufFrom = new Int32Array(maxEdges);
  const shufTo = new Int32Array(maxEdges);
  const shufWeight = new Float64Array(maxEdges);

  const ginis: number[] = [];
  const tops: number[] = [];
  const transitivities: number[] = [];

  for (let sample = 0; sample < samples; sample += 1) {
    let edgeCount = 0;
    if (useDenseMatrix && triadWork) {
      const { weights } = triadWork;
      weights.fill(0);
      for (let item = 0; item < itemCount; item += 1) {
        const owner = rng.int(n);
        const start = itemStarts[item]!;
        const end = itemStarts[item + 1]!;
        for (let cursor = start; cursor < end; cursor += 1) {
          const from = actFrom[cursor]!;
          if (from === owner) continue;
          const cell = from * n + owner;
          weights[cell] = weights[cell]! + actWeight[cursor]!;
        }
      }
      for (let from = 0; from < n; from += 1) {
        const row = from * n;
        for (let to = 0; to < n; to += 1) {
          const weight = weights[row + to]!;
          if (weight <= 0) continue;
          shufFrom[edgeCount] = from;
          shufTo[edgeCount] = to;
          shufWeight[edgeCount] = weight;
          edgeCount += 1;
        }
      }
    } else {
      for (let item = 0; item < itemCount; item += 1) {
        const owner = rng.int(n);
        const start = itemStarts[item]!;
        const end = itemStarts[item + 1]!;
        for (let cursor = start; cursor < end; cursor += 1) {
          const from = actFrom[cursor]!;
          if (from === owner) continue;
          shufFrom[edgeCount] = from;
          shufTo[edgeCount] = owner;
          shufWeight[edgeCount] = actWeight[cursor]!;
          edgeCount += 1;
        }
      }
    }
    const pr = runPageRankIndexed(
      n,
      shufFrom,
      shufTo,
      shufWeight,
      edgeCount,
      HIERARCHY_DAMPING,
      pageRankWork,
    );
    const earned = earnedPrestige(pr);
    ginis.push(gini(earned) ?? 0);
    tops.push(topDecileShare(earned) ?? 0);
    if (measureTransitivity && triadWork) {
      const triad = useDenseMatrix
        ? runTriadTransitivityFromMatrix(n, triadWork)
        : runTriadTransitivityIndexed(n, shufFrom, shufTo, shufWeight, edgeCount, triadWork);
      if (triad.value !== undefined) transitivities.push(triad.value);
    }
  }

  const mean = (values: number[]) => values.reduce((sum, value) => sum + value, 0) / values.length;
  const p95 = (values: number[]) =>
    [...values].sort((a, b) => a - b)[Math.max(0, Math.ceil(values.length * 0.95) - 1)]!;
  const pValue = (values: number[], value: number) =>
    (1 + values.filter((candidate) => candidate >= value - TIE_EPSILON).length) /
    (values.length + 1);

  const giniPValue = pValue(ginis, observed.gini);
  const transitivityPValue =
    measureTransitivity && transitivities.length > 0
      ? pValue(transitivities, observed.transitivity!)
      : undefined;

  return {
    samples,
    seed,
    items: itemCount,
    giniMean: mean(ginis),
    giniP95: p95(ginis),
    giniPValue,
    topDecileMean: mean(tops),
    topDecileP95: p95(tops),
    topDecilePValue: pValue(tops, observed.topDecile),
    exceedsChance: giniPValue < 0.05,
    ...(transitivityPValue !== undefined
      ? {
          transitivityMean: mean(transitivities),
          transitivityP95: p95(transitivities),
          transitivityPValue,
          transitivityExceedsChance: transitivityPValue < 0.05,
        }
      : {}),
  };
}

/**
 * Select interior snapshot ticks to prune when stored history exceeds
 * `maxPoints`. Pins index `0` (the baseline) and preserves the newest
 * `recentReserve` snapshots at native spacing; among older interior points,
 * greedily removes whichever point produces the smallest merged tick gap
 * `ticks[next] - ticks[prev]` (breaking ties toward older points).
 */
export function selectTicksToPrune(
  sortedTicks: readonly number[],
  maxPoints = HIERARCHY_MAX_SNAPSHOTS,
  recentReserve = Math.floor(maxPoints * 0.25),
): number[] {
  const len = sortedTicks.length;
  if (len <= maxPoints || maxPoints < 2) return [];
  const toRemove = len - maxPoints;
  const effectiveReserve = Math.max(1, Math.min(recentReserve, maxPoints - 1));
  const lastEligible = len - effectiveReserve - 1;

  const prev = new Int32Array(len);
  const next = new Int32Array(len);
  const alive = new Uint8Array(len);
  for (let i = 0; i < len; i += 1) {
    prev[i] = i - 1;
    next[i] = i + 1;
    alive[i] = 1;
  }
  next[len - 1] = -1;

  const pruned: number[] = [];
  for (let removed = 0; removed < toRemove; removed += 1) {
    let bestIndex = -1;
    let bestMergedGap = Number.POSITIVE_INFINITY;
    // Prefer older interior points outside the protected recent reserve; fall
    // back to any interior point only if the protected tail itself exceeds budget.
    const upperBound = lastEligible >= 1 ? lastEligible : len - 2;
    for (let i = 1; i <= upperBound; i += 1) {
      if (alive[i] === 0) continue;
      const p = prev[i]!;
      const q = next[i]!;
      if (p < 0 || q < 0) continue;
      const mergedGap = sortedTicks[q]! - sortedTicks[p]!;
      if (mergedGap < bestMergedGap) {
        bestMergedGap = mergedGap;
        bestIndex = i;
      }
    }
    if (bestIndex < 0) {
      for (let i = 1; i < len - 1; i += 1) {
        if (alive[i] === 0) continue;
        const p = prev[i]!;
        const q = next[i]!;
        if (p < 0 || q < 0) continue;
        const mergedGap = sortedTicks[q]! - sortedTicks[p]!;
        if (mergedGap < bestMergedGap) {
          bestMergedGap = mergedGap;
          bestIndex = i;
        }
      }
    }
    if (bestIndex < 0) break;
    alive[bestIndex] = 0;
    const p = prev[bestIndex]!;
    const q = next[bestIndex]!;
    next[p] = q;
    prev[q] = p;
    pruned.push(sortedTicks[bestIndex]!);
  }
  return pruned.sort((a, b) => a - b);
}

function emptyReceived(): RankedAgent["received"] {
  return {
    weight: 0,
    deferrers: 0,
    adopt: 0,
    inspect: 0,
    maintain: 0,
    fork: 0,
    lineage: 0,
    learn: 0,
  };
}

interface IChannelComputation {
  metrics: IHierarchyChannelMetrics;
  prestigeByAgent: Map<string, number>;
  weightByAgent: Map<string, number>;
  rankByAgent: Map<string, number>;
}

/**
 * Compute PageRank, reciprocity, transitivity, and item-authorship null model
 * independently for one deference channel (`artifacts` or `skills`).
 */
function computeChannelMetrics(
  channel: DeferenceChannel,
  nodeIds: readonly string[],
  acts: readonly DeferenceAct[],
  totalWeight: number,
  seed: number,
  nullSamples: number,
): IChannelComputation {
  const n = nodeIds.length;
  const edges = aggregateEdges(acts);
  const pr = pageRank(nodeIds, edges);
  const earned = earnedPrestige(pr);
  const weight = edges.reduce((sum, edge) => sum + edge.weight, 0);
  const recip = weightedReciprocity(nodeIds, edges);
  const triads = triadTransitivity(nodeIds, edges);

  const weightByAgent = new Map(nodeIds.map((id) => [id, 0]));
  for (const act of acts) {
    weightByAgent.set(act.toId, (weightByAgent.get(act.toId) ?? 0) + act.weight);
  }
  const prestigeByAgent = new Map(
    nodeIds.map((id, position) => [id, (pr.ranks[position] ?? 0) * n]),
  );

  const insufficient: IHierarchyChannelMetrics["insufficient"] = {};
  let prestigeGini: number | undefined;
  let topDecile: number | undefined;
  let nullModel: HierarchyNullModel | undefined;

  if (edges.length >= HIERARCHY_MIN_EDGES && n >= 3) {
    prestigeGini = gini(earned);
    topDecile = topDecileShare(earned);
    if (prestigeGini !== undefined && topDecile !== undefined) {
      nullModel = nullModelConcentration(
        nodeIds,
        acts,
        { gini: prestigeGini, topDecile, transitivity: triads.value },
        seed,
        nullSamples,
      );
    }
  } else {
    insufficient.concentration = `${edges.length} deference links measured; needs at least ${HIERARCHY_MIN_EDGES}`;
  }

  if (triads.value === undefined) {
    insufficient.transitivity = `${triads.complete} fully resolved triads; needs at least ${HIERARCHY_MIN_TRIADS}`;
  }

  const ordered = nodeIds
    .map((id) => ({
      id,
      prestige: prestigeByAgent.get(id) ?? 0,
      weight: weightByAgent.get(id) ?? 0,
    }))
    .sort(
      (first, second) =>
        second.prestige - first.prestige ||
        second.weight - first.weight ||
        first.id.localeCompare(second.id),
    );

  const rankByAgent = new Map<string, number>();
  if (insufficient.concentration === undefined) {
    let previous: { prestige: number; rank: number } | undefined;
    ordered.forEach((entry, position) => {
      if (entry.weight <= 0) return;
      const rank =
        previous && Math.abs(previous.prestige - entry.prestige) < TIE_EPSILON
          ? previous.rank
          : position + 1;
      rankByAgent.set(entry.id, rank);
      previous = { prestige: entry.prestige, rank };
    });
  }

  const leaders = ordered.filter((entry) => rankByAgent.has(entry.id)).slice(0, 3);

  return {
    metrics: {
      channel,
      acts: acts.length,
      edges: edges.length,
      weight,
      weightShare: totalWeight > 0 ? weight / totalWeight : 0,
      prestigeFloor: pr.floor * n,
      deferringAgents: new Set(edges.map((edge) => edge.fromId)).size,
      deferredToAgents: new Set(edges.map((edge) => edge.toId)).size,
      ...(edges.length > 0 ? { reciprocity: recip.reciprocity } : {}),
      mutualPairs: recip.mutualPairs,
      directedPairs: recip.directedPairs,
      prestigeGini,
      topDecileShare: topDecile,
      nullModel,
      transitivity: triads.value,
      completeTriads: triads.complete,
      transitiveTriads: triads.transitive,
      leaders,
      insufficient,
    },
    prestigeByAgent,
    weightByAgent,
    rankByAgent,
  };
}

/**
 * Compute the full observer-only hierarchy report over live state and fossils,
 * including overall metrics, item-authorship null tests, weighted reciprocity,
 * and separate physical-artifact vs learned-skill channel analyses.
 */
export function computeHierarchy(
  world: WorldState,
  options: { fossils?: HierarchyFossils; nullSamples?: number } = {},
): HierarchyReport {
  const fossils = options.fossils ?? world.fossils ?? {};
  const nodeIds = world.agents.map((agent) => agent.id);
  const acts = collectDeferenceActs(world, fossils);
  const edges = aggregateEdges(acts);
  const pagerank = pageRank(nodeIds, edges);
  const ranks = pagerank.ranks;
  const earned = earnedPrestige(pagerank);
  const n = nodeIds.length;
  const nullSamples = options.nullSamples ?? HIERARCHY_NULL_SAMPLES;
  const baseSeed = (Math.imul(world.seed >>> 0, 0x9e3779b1) ^ world.tick) >>> 0;

  const received = new Map(nodeIds.map((id) => [id, emptyReceived()]));
  const deferrers = new Map(nodeIds.map((id) => [id, new Map<string, number>()]));
  const given = new Map(nodeIds.map((id) => [id, { weight: 0, targets: new Set<string>() }]));
  for (const act of acts) {
    const target = received.get(act.toId)!;
    target[act.relation] += 1;
    target.weight += act.weight;
    const byDeferrer = deferrers.get(act.toId)!;
    byDeferrer.set(act.fromId, (byDeferrer.get(act.fromId) ?? 0) + act.weight);
    const source = given.get(act.fromId)!;
    source.weight += act.weight;
    source.targets.add(act.toId);
  }

  const speech = new Map(nodeIds.map((id) => [id, { delivered: 0, heardBy: new Set<string>() }]));
  for (const message of world.messages ?? []) {
    if (message.deliveredTick === undefined) continue;
    const sender = speech.get(message.fromId);
    if (!sender) continue;
    sender.delivered += 1;
    if (message.toId !== message.fromId) sender.heardBy.add(message.toId);
  }

  const liveArtifactIds = new Set<string>();
  const authoredArtifacts = new Map<string, number>();
  for (const artifact of world.artifacts) {
    liveArtifactIds.add(artifact.id);
    const creator = creatorOf(artifact);
    if (creator) authoredArtifacts.set(creator, (authoredArtifacts.get(creator) ?? 0) + 1);
  }
  const authoredFossilArtifacts = new Map<string, number>();
  const seenFossilArtifactIds = new Set<string>();
  for (const fossil of fossils.artifacts ?? []) {
    if (!fossil?.id || liveArtifactIds.has(fossil.id) || seenFossilArtifactIds.has(fossil.id)) {
      continue;
    }
    seenFossilArtifactIds.add(fossil.id);
    const creator = creatorOf(fossil);
    if (creator) {
      authoredFossilArtifacts.set(creator, (authoredFossilArtifacts.get(creator) ?? 0) + 1);
    }
  }

  const authoredSkills = new Map<string, { skills: number; uses: number }>();
  for (const action of world.actionLibrary) {
    const entry = authoredSkills.get(action.authorId) ?? { skills: 0, uses: 0 };
    entry.skills += 1;
    entry.uses += Number.isFinite(action.uses) ? action.uses : 0;
    authoredSkills.set(action.authorId, entry);
  }
  const authoredFossilSkills = new Map<string, number>();
  for (const fossil of fossils.skills ?? []) {
    if (!fossil?.id || !fossil.authorId) continue;
    authoredFossilSkills.set(fossil.authorId, (authoredFossilSkills.get(fossil.authorId) ?? 0) + 1);
  }

  const deferenceWeight = edges.reduce((sum, edge) => sum + edge.weight, 0);
  const artifactActs = acts.filter((act) => act.relation !== "learn");
  const skillActs = acts.filter((act) => act.relation === "learn");
  const artifactChannel = computeChannelMetrics(
    "artifacts",
    nodeIds,
    artifactActs,
    deferenceWeight,
    (baseSeed ^ 0x51f15e1d) >>> 0,
    nullSamples,
  );
  const skillChannel = computeChannelMetrics(
    "skills",
    nodeIds,
    skillActs,
    deferenceWeight,
    (baseSeed ^ 0x2c1b3c6d) >>> 0,
    nullSamples,
  );

  const agents: RankedAgent[] = world.agents.map((agent, position) => {
    const incoming = received.get(agent.id)!;
    const byDeferrer = deferrers.get(agent.id)!;
    incoming.deferrers = byDeferrer.size;
    const outgoing = given.get(agent.id)!;
    const voice = speech.get(agent.id)!;
    const skills = authoredSkills.get(agent.id);
    return {
      id: agent.id,
      name: agent.name,
      color: agent.color,
      prestige: (ranks[position] ?? 0) * n,
      channelPrestige: {
        artifacts: artifactChannel.prestigeByAgent.get(agent.id) ?? 0,
        skills: skillChannel.prestigeByAgent.get(agent.id) ?? 0,
        artifactsWeight: artifactChannel.weightByAgent.get(agent.id) ?? 0,
        skillsWeight: skillChannel.weightByAgent.get(agent.id) ?? 0,
        ...(artifactChannel.rankByAgent.has(agent.id)
          ? { artifactsRank: artifactChannel.rankByAgent.get(agent.id) }
          : {}),
        ...(skillChannel.rankByAgent.has(agent.id)
          ? { skillsRank: skillChannel.rankByAgent.get(agent.id) }
          : {}),
      },
      received: incoming,
      given: { weight: outgoing.weight, targets: outgoing.targets.size },
      authored: {
        artifacts: authoredArtifacts.get(agent.id) ?? 0,
        skills: skills?.skills ?? 0,
        skillUses: skills?.uses ?? 0,
        fossilArtifacts: authoredFossilArtifacts.get(agent.id) ?? 0,
        fossilSkills: authoredFossilSkills.get(agent.id) ?? 0,
      },
      activity: {
        builds: agent.builds ?? 0,
        crafts: agent.crafts ?? 0,
        discoveries: agent.discoveries ?? 0,
        artifactsTouched: agent.artifactsTouched ?? 0,
      },
      speech: { delivered: voice.delivered, heardBy: voice.heardBy.size },
      topDeferrers: [...byDeferrer]
        .sort((first, second) => second[1] - first[1] || first[0].localeCompare(second[0]))
        .slice(0, 3)
        .map(([id, weight]) => ({ id, weight })),
    };
  });
  agents.sort(
    (first, second) =>
      second.prestige - first.prestige ||
      second.received.weight - first.received.weight ||
      first.id.localeCompare(second.id),
  );

  const recip = weightedReciprocity(nodeIds, edges);
  const triads = triadTransitivity(nodeIds, edges);
  const metrics: HierarchyMetrics = {
    agents: n,
    deferenceActs: acts.length,
    deferenceEdges: edges.length,
    deferenceWeight,
    prestigeFloor: pagerank.floor * n,
    deferringAgents: new Set(edges.map((edge) => edge.fromId)).size,
    deferredToAgents: new Set(edges.map((edge) => edge.toId)).size,
    ...(edges.length > 0 ? { reciprocity: recip.reciprocity } : {}),
    mutualPairs: recip.mutualPairs,
    directedPairs: recip.directedPairs,
    completeTriads: triads.complete,
    transitiveTriads: triads.transitive,
    artifacts: world.artifacts.length,
    forkedArtifacts: world.artifacts.filter(
      (artifact) => artifact.parentId !== undefined || artifact.generation > 1,
    ).length,
    fossilArtifacts: fossils.artifacts?.length ?? 0,
    fossilSkills: fossils.skills?.length ?? 0,
    channels: {
      artifacts: artifactChannel.metrics,
      skills: skillChannel.metrics,
    },
    insufficient: {},
  };

  if (triads.value !== undefined) metrics.transitivity = triads.value;
  else {
    metrics.insufficient.transitivity = `${triads.complete} fully resolved triads; needs at least ${HIERARCHY_MIN_TRIADS}`;
  }

  if (edges.length >= HIERARCHY_MIN_EDGES && n >= 3) {
    metrics.prestigeGini = gini(earned);
    metrics.topDecileShare = topDecileShare(earned);
    if (metrics.prestigeGini !== undefined && metrics.topDecileShare !== undefined) {
      metrics.nullModel = nullModelConcentration(
        nodeIds,
        acts,
        {
          gini: metrics.prestigeGini,
          topDecile: metrics.topDecileShare,
          transitivity: metrics.transitivity,
        },
        baseSeed,
        nullSamples,
      );
    }
  } else {
    metrics.insufficient.concentration = `${edges.length} deference links measured; needs at least ${HIERARCHY_MIN_EDGES}`;
  }

  const generations = world.artifacts
    .map((artifact) => artifact.generation)
    .filter((generation) => Number.isFinite(generation) && generation >= 1);
  if (generations.length) {
    metrics.lineageMaxGeneration = Math.max(...generations);
    metrics.lineageMeanGeneration =
      generations.reduce((sum, generation) => sum + generation, 0) / generations.length;
  } else metrics.insufficient.lineage = "no artifacts in the world";

  // Ranks exist only once the population measure is meaningful, and only for
  // bots that measurably received deference. Ties share the same rank.
  if (metrics.insufficient.concentration === undefined) {
    let previous: RankedAgent | undefined;
    agents.forEach((agent, position) => {
      if (agent.received.weight <= 0) return;
      agent.rank =
        previous && Math.abs(previous.prestige - agent.prestige) < TIE_EPSILON
          ? previous.rank
          : position + 1;
      previous = agent;
    });
  }

  return {
    tick: world.tick,
    seed: world.seed,
    agents,
    metrics,
    method: {
      measure: "pagerank",
      damping: HIERARCHY_DAMPING,
      weights: DEFERENCE_WEIGHTS,
      minEdges: HIERARCHY_MIN_EDGES,
      minTriads: HIERARCHY_MIN_TRIADS,
      nullModel: HIERARCHY_NULL_MODEL_VERSION,
      speechCounted: false,
    },
  };
}

/** Build a compact persisted history snapshot point from a full hierarchy report. */
export function hierarchyHistoryPoint(
  report: HierarchyReport,
  kind: HierarchyHistoryPoint["kind"],
  createdAt: number,
): HierarchyHistoryPoint {
  const { metrics } = report;
  const artifacts = metrics.channels.artifacts;
  const skills = metrics.channels.skills;
  return {
    tick: report.tick,
    createdAt,
    kind,
    deferenceEdges: metrics.deferenceEdges,
    deferenceWeight: metrics.deferenceWeight,
    prestigeGini: metrics.prestigeGini,
    topDecileShare: metrics.topDecileShare,
    nullGiniP95: metrics.nullModel?.giniP95,
    nullTopDecileP95: metrics.nullModel?.topDecileP95,
    exceedsChance: metrics.nullModel?.exceedsChance,
    transitivity: metrics.transitivity,
    nullTransitivityP95: metrics.nullModel?.transitivityP95,
    reciprocity: metrics.reciprocity,
    completeTriads: metrics.completeTriads,
    lineageMaxGeneration: metrics.lineageMaxGeneration,
    artifactGini: artifacts.prestigeGini,
    artifactNullGiniP95: artifacts.nullModel?.giniP95,
    artifactExceedsChance: artifacts.nullModel?.exceedsChance,
    artifactReciprocity: artifacts.reciprocity,
    skillGini: skills.prestigeGini,
    skillNullGiniP95: skills.nullModel?.giniP95,
    nullModelVersion: report.method.nullModel,
    leaders: report.agents
      .filter((agent) => agent.rank !== undefined)
      .slice(0, 3)
      .map((agent) => ({ id: agent.id, prestige: agent.prestige })),
  };
}
