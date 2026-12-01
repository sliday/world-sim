import { DurableObject } from "cloudflare:workers";
import agentCore from "./nullclaw/agent_core.wasm";
import { generateAgentName } from "../src/sim/names";
import { withTickRate } from "../src/sim/tick-age";
import {
  addEvent,
  advanceWorld,
  applyDirective,
  calculateMetrics,
  createInitialWorld,
  decisionAgentsDue,
  decisionHoldStats,
  decisionObservation,
  deliverMessagesDue,
  ensureAgentOperatingSystem,
  mechanismsForCondition,
  MODEL_MACROTURN_INTERVAL_TICKS,
  publicSnapshot,
  recordFailedDecision,
} from "../src/sim/engine";
import {
  assignableActionIcons,
  modelActionPrimitives,
  validateActionProposal,
} from "../src/sim/action-sandbox";
import {
  AGENT_MEMORY_CONTEXT_TOKENS,
  AGENT_MEMORY_TOKEN_CAP,
  collapseRepeatedMemory,
  compactMemoryLog,
  estimateMemoryTokens,
  memoryRunKey,
  type DurableMemoryEntry,
} from "../src/sim/memory-log";
import {
  nextWorldDiaryTick,
  normalizeWorldDiaryLines,
  WORLD_DIARY_INTERVAL_TICKS,
} from "../src/sim/world-diary";
import { runHeldOutAssay } from "../src/sim/held-out-assay";
import { encodeSnapshotFrame, type SentTerrain } from "../src/sim/snapshot-stream";
import type { HierarchyApiResponse } from "../src/sim/hierarchy";
import { HierarchyHistoryStore } from "./hierarchy-history";
import { ARTIFACT_DECAY_WINDOW_TICKS, SKILL_FORGETTING_WINDOW_TICKS } from "../src/sim/pruning";
import {
  CLEF_MODEL,
  ClefDecisionError,
  prepareClefDecision,
  requestClefDirective,
  type ClefHarnessOptions,
} from "../src/sim/clef-decisions";
import { createClefClient } from "../src/sim/clef-client";
import { baseHarness, situationFeatures } from "../src/sim/harness";
import { runImprovementRound } from "../src/sim/harness-improver";
import { boundLibrary, libraryIndex } from "../src/sim/harness-library";
import {
  adoptedAgentHarness,
  createRoundDeps,
  decisionIsOpen,
  failedHarnessRoundRow,
  harnessComponentCounts,
  harnessConfig,
  harnessEventText,
  harnessRoundId,
  harnessRoundRow,
  nextRoundTickAfter,
  pickRoundAgent,
  ROUND_DEADLINE_MS,
  roundSeed,
  roundSkipReason,
  type HarnessConfig,
  type HarnessRoundRow,
} from "../src/sim/harness-runtime";
import type {
  ClefClient,
  HarnessComponent,
  LibraryEntry,
  RoundResult,
} from "../src/sim/harness-types";
import type {
  Agent,
  AgentActionProposal,
  AgentDirective,
  ArtifactSpecification,
  ControllerAction,
  CreativeSessionProposal,
  MaterialKind,
  WorldDiaryEntry,
  WorldEvent,
  WorldState,
} from "../src/sim/types";

interface Env {
  WORLD: DurableObjectNamespace<WorldRoom>;
  ASSETS: Fetcher;
  OPENROUTER_API_KEY?: string;
  LLM_ENABLED: string;
  LLM_PARALLELISM: string;
  MAX_LLM_CALLS_PER_DAY: string;
  WORLD_SEED: string;
  ALARM_INTERVAL_MS: string;
  HARNESS_LEARNING?: string;
  HARNESS_K?: string;
  HARNESS_MODE?: string;
  HARNESS_ROUND_INTERVAL_TICKS?: string;
}

const TEXT_GENERATION_MODEL = "~deepseek/deepseek-flash-latest";
const HARNESS_ROUND_ROWS = 200;

interface OpenRouterResponse {
  model?: string;
  choices?: Array<{
    finish_reason?: string | null;
    message?: { content?: string | null };
    error?: { message?: string };
  }>;
  usage?: { cost?: number };
  error?: { message?: string };
}

interface ModelDirectiveResult {
  directive: AgentDirective;
  model?: string;
  cost: number;
  /** Why text generation was skipped; the Clef choice was kept without its text. */
  degraded?: string;
}

interface ModelDiaryResult {
  lines: string[];
  model?: string;
  cost: number;
}

class ModelDecisionError extends Error {
  readonly retryable: boolean;

  constructor(message: string, retryable: boolean) {
    super(message);
    this.name = "ModelDecisionError";
    this.retryable = retryable;
  }
}

interface MemorySummaryRow {
  [key: string]: SqlStorageValue;
  summary: string;
  tokens: number;
  compactions: number;
  through_seq: number;
}

interface MemoryTotalRow {
  [key: string]: SqlStorageValue;
  tokens: number;
  entries: number;
}

interface MemoryEntryRow {
  [key: string]: SqlStorageValue;
  seq: number;
  tick: number;
  kind: string;
  content: string;
  tokens: number;
  firstTick: number;
  lastTick: number;
  repeatCount: number;
}

interface AgentMemoryView {
  agentId: string;
  tokenCap: number;
  estimatedTokens: number;
  entries: number;
  compactions: number;
  summary: string;
  recent: DurableMemoryEntry[];
}

interface DiaryEntryRow {
  [key: string]: SqlStorageValue;
  id: number;
  startTick: number;
  endTick: number;
  linesJson: string;
  model: string;
  createdAt: number;
}

interface DiaryStateRow {
  [key: string]: SqlStorageValue;
  startTick: number;
  nextTick: number;
  baselineJson: string;
  lastError: string;
}

interface DiaryEventRow {
  [key: string]: SqlStorageValue;
  tick: number;
  kind: string;
  text: string;
}

interface DiaryEventCountRow {
  [key: string]: SqlStorageValue;
  kind: string;
  count: number;
}

interface HarnessStateRow {
  [key: string]: SqlStorageValue;
  nextRoundTick: number;
  roundsCompleted: number;
  lastRoundError: string;
}

interface JsonRow {
  [key: string]: SqlStorageValue;
  json: string;
}

interface HarnessCountRow {
  [key: string]: SqlStorageValue;
  condition: string;
  count: number;
}

interface HarnessReport extends HarnessConfig {
  interactionCondition: string;
  sharedLibrary: boolean;
  nextRoundTick: number;
  roundsCompleted: number;
  lastRoundError?: string;
  library: {
    counts: Record<string, number>;
    latest: Array<{
      id: string;
      cue: string;
      lesson?: string;
      confidence?: string;
      condition: string;
      visibility: string;
      agentId: string;
      createdTick: number;
    }>;
  };
  rounds: HarnessRoundRow[];
  agents: Array<{
    id: string;
    name: string;
    revision: number;
    origin: string;
    roundId?: string;
    adoptedTick?: number;
    components: Record<HarnessComponent, number>;
  }>;
}

/** One Harness² round as the Worker ran it: the result, or the error that sent the agent back
 * to its routine decision. Calls and cost count the Clef requests the round sent. */
interface HarnessRoundOutcome {
  roundId: string;
  cue: string;
  calls: number;
  cost: number;
  result?: RoundResult;
  error?: string;
}

interface PolicyExports extends WebAssembly.Exports {
  choose_policy: (
    observationBytes: number,
    hazardPercent: number,
    stalledSteps: number,
    lineageDepth: number,
  ) => number;
  facilitate_extension: (
    evidenceCount: number,
    knownActions: number,
    programSteps: number,
    algorithmBytes: number,
  ) => number;
}

const responseHeaders = {
  "content-type": "application/json; charset=utf-8",
  "cache-control": "no-store",
};

const agentDirectiveResponseFormat = {
  type: "json_schema",
  json_schema: {
    name: "agent_directive",
    strict: true,
    schema: {
      type: "object",
      properties: {
        goal: {
          type: "string",
          enum: ["explore", "gather", "build", "inspect", "maintain", "craft", "create"],
        },
        targetMaterial: {
          type: "string",
          enum: ["water", "fungus", "mineral", "cellulose", "chitin"],
        },
        controllerAction: {
          type: "string",
          enum: ["collect-water", "remediate", "heal", "grow", "signal"],
        },
        note: { type: "string", maxLength: 120 },
        actionId: { type: "string", maxLength: 32 },
        icon: { type: "string", enum: assignableActionIcons },
        craftActionId: { type: "string", maxLength: 32 },
        artifactSpecification: {
          type: ["object", "null"],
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
        creativeSession: {
          type: ["object", "null"],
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
        speech: { type: "string", maxLength: 80 },
      },
      required: [
        "goal",
        "targetMaterial",
        "controllerAction",
        "note",
        "actionId",
        "icon",
        "craftActionId",
        "artifactSpecification",
        "creativeSession",
        "speech",
      ],
      additionalProperties: false,
    },
  },
} as const;

const worldDiaryResponseFormat = {
  type: "json_schema",
  json_schema: {
    name: "world_diary",
    strict: true,
    schema: {
      type: "object",
      properties: {
        lines: {
          type: "array",
          minItems: 1,
          maxItems: 5,
          items: { type: "string", maxLength: 140 },
        },
      },
      required: ["lines"],
      additionalProperties: false,
    },
  },
} as const;

function json(data: unknown, init: ResponseInit = {}): Response {
  const headers = new Headers(responseHeaders);
  for (const [name, value] of new Headers(init.headers)) headers.set(name, value);
  return Response.json(data, { ...init, headers });
}

function positiveInteger(value: string | undefined, fallback: number, maximum: number): number {
  const parsed = Number.parseInt(value ?? "", 10);
  return Number.isFinite(parsed) && parsed > 0 ? Math.min(parsed, maximum) : fallback;
}

function openRouterEnabled(env: Env): boolean {
  return env.LLM_ENABLED === "true" && Boolean(env.OPENROUTER_API_KEY);
}

export class WorldRoom extends DurableObject<Env> {
  private world?: WorldState;
  private policy?: PolicyExports;
  private hierarchyStore?: HierarchyHistoryStore;
  // Terrain of the last broadcast; lost on eviction, so the next frame is then a full snapshot.
  private sentTerrain?: SentTerrain;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    void ctx.blockConcurrencyWhile(async () => {
      ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS agent_memory_entries (
          seq INTEGER PRIMARY KEY AUTOINCREMENT,
          agent_id TEXT NOT NULL,
          tick INTEGER NOT NULL,
          kind TEXT NOT NULL,
          content TEXT NOT NULL,
          tokens INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS agent_memory_entries_agent_seq
          ON agent_memory_entries(agent_id, seq);
        CREATE TABLE IF NOT EXISTS agent_memory_summaries (
          agent_id TEXT PRIMARY KEY,
          summary TEXT NOT NULL,
          tokens INTEGER NOT NULL,
          compactions INTEGER NOT NULL,
          through_seq INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS world_diary_events (
          id TEXT PRIMARY KEY,
          tick INTEGER NOT NULL,
          kind TEXT NOT NULL,
          text TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS world_diary_events_tick
          ON world_diary_events(tick);
        CREATE TABLE IF NOT EXISTS world_diary_entries (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          start_tick INTEGER NOT NULL,
          end_tick INTEGER NOT NULL UNIQUE,
          lines_json TEXT NOT NULL,
          model TEXT NOT NULL,
          cost REAL NOT NULL,
          created_at INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS world_diary_state (
          singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
          start_tick INTEGER NOT NULL,
          next_tick INTEGER NOT NULL,
          baseline_json TEXT NOT NULL,
          last_error TEXT NOT NULL DEFAULT ''
        );
        CREATE TABLE IF NOT EXISTS harness_library (
          id TEXT PRIMARY KEY,
          interaction_condition TEXT NOT NULL,
          created_tick INTEGER NOT NULL,
          entry_json TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS harness_library_condition_tick
          ON harness_library(interaction_condition, created_tick);
        CREATE TABLE IF NOT EXISTS harness_rounds (
          seq INTEGER PRIMARY KEY AUTOINCREMENT,
          tick INTEGER NOT NULL,
          agent_id TEXT NOT NULL,
          record_json TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS harness_state (
          singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
          next_round_tick INTEGER NOT NULL,
          rounds_completed INTEGER NOT NULL DEFAULT 0,
          last_round_error TEXT NOT NULL DEFAULT ''
        );
      `);
      const memoryColumns = new Set(
        ctx.storage.sql
          .exec<{ [key: string]: SqlStorageValue; name: string }>(
            "PRAGMA table_info(agent_memory_entries)",
          )
          .toArray()
          .map((column) => column.name),
      );
      if (!memoryColumns.has("first_tick"))
        ctx.storage.sql.exec("ALTER TABLE agent_memory_entries ADD COLUMN first_tick INTEGER");
      if (!memoryColumns.has("last_tick"))
        ctx.storage.sql.exec("ALTER TABLE agent_memory_entries ADD COLUMN last_tick INTEGER");
      if (!memoryColumns.has("repeat_count"))
        ctx.storage.sql.exec(
          "ALTER TABLE agent_memory_entries ADD COLUMN repeat_count INTEGER NOT NULL DEFAULT 1",
        );
      if (!memoryColumns.has("fingerprint"))
        ctx.storage.sql.exec("ALTER TABLE agent_memory_entries ADD COLUMN fingerprint TEXT");
      ctx.storage.sql.exec(
        `UPDATE agent_memory_entries
         SET first_tick = COALESCE(first_tick, tick),
             last_tick = COALESCE(last_tick, tick),
             repeat_count = MAX(1, repeat_count)`,
      );
    });
  }

  private memorySummary(agentId: string): MemorySummaryRow | undefined {
    return this.ctx.storage.sql
      .exec<MemorySummaryRow>(
        "SELECT summary, tokens, compactions, through_seq FROM agent_memory_summaries WHERE agent_id = ?",
        agentId,
      )
      .toArray()[0];
  }

  private memoryTotal(agentId: string): MemoryTotalRow {
    return this.ctx.storage.sql
      .exec<MemoryTotalRow>(
        "SELECT COALESCE(SUM(tokens), 0) AS tokens, COUNT(*) AS entries FROM agent_memory_entries WHERE agent_id = ?",
        agentId,
      )
      .one();
  }

  private readAgentMemory(agentId: string, limit = 12): AgentMemoryView {
    const summary = this.memorySummary(agentId);
    const total = this.memoryTotal(agentId);
    const fetchLimit = Math.max(1, Math.min(1_000, Math.floor(limit) * 64));
    const recentRows = this.ctx.storage.sql
      .exec<MemoryEntryRow>(
        `SELECT seq, tick, kind, content, tokens,
                first_tick AS firstTick, last_tick AS lastTick, repeat_count AS repeatCount
         FROM agent_memory_entries
         WHERE agent_id = ? ORDER BY seq DESC LIMIT ?`,
        agentId,
        fetchLimit,
      )
      .toArray()
      .reverse();
    const recent = collapseRepeatedMemory(recentRows).slice(-Math.max(1, Math.floor(limit)));
    return {
      agentId,
      tokenCap: AGENT_MEMORY_TOKEN_CAP,
      estimatedTokens: total.tokens + (summary?.tokens ?? 0),
      entries: total.entries,
      compactions: summary?.compactions ?? 0,
      summary: summary?.summary ?? "",
      recent,
    };
  }

  private compactAgentMemory(agentId: string): void {
    const summary = this.memorySummary(agentId);
    const total = this.memoryTotal(agentId);
    if (total.tokens + (summary?.tokens ?? 0) <= AGENT_MEMORY_TOKEN_CAP) return;
    const entries = this.ctx.storage.sql
      .exec<MemoryEntryRow>(
        `SELECT seq, tick, kind, content, tokens,
                first_tick AS firstTick, last_tick AS lastTick, repeat_count AS repeatCount
         FROM agent_memory_entries
         WHERE agent_id = ? ORDER BY seq ASC`,
        agentId,
      )
      .toArray();
    const compacted = compactMemoryLog(entries, summary?.summary);
    if (!compacted) return;
    this.ctx.storage.sql.exec(
      "DELETE FROM agent_memory_entries WHERE agent_id = ? AND seq <= ?",
      agentId,
      compacted.throughSeq,
    );
    this.ctx.storage.sql.exec(
      `INSERT INTO agent_memory_summaries
        (agent_id, summary, tokens, compactions, through_seq)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(agent_id) DO UPDATE SET
        summary = excluded.summary,
        tokens = excluded.tokens,
        compactions = excluded.compactions,
        through_seq = excluded.through_seq`,
      agentId,
      compacted.summary,
      compacted.summaryTokens,
      (summary?.compactions ?? 0) + 1,
      compacted.throughSeq,
    );
  }

  private appendAgentMemory(
    agentId: string,
    tick: number,
    kind: string,
    content: string,
    firstTick = tick,
    repeatCount = 1,
  ): void {
    const bounded = content.replace(/\s+/g, " ").trim().slice(0, 600);
    if (!bounded) return;
    const boundedKind = kind.slice(0, 24);
    const fingerprint = memoryRunKey(boundedKind, bounded);
    const latest = this.ctx.storage.sql
      .exec<MemoryEntryRow>(
        `SELECT seq, tick, kind, content, tokens, fingerprint,
                first_tick AS firstTick, last_tick AS lastTick, repeat_count AS repeatCount
         FROM agent_memory_entries
         WHERE agent_id = ? ORDER BY seq DESC LIMIT 1`,
        agentId,
      )
      .toArray()[0];
    if (latest && memoryRunKey(latest.kind, latest.content) === fingerprint) {
      this.ctx.storage.sql.exec(
        `UPDATE agent_memory_entries
         SET tick = ?, last_tick = ?, repeat_count = ?, fingerprint = ?
         WHERE seq = ?`,
        tick,
        tick,
        Math.max(1, latest.repeatCount ?? 1) + Math.max(1, repeatCount),
        fingerprint,
        latest.seq,
      );
      return;
    }
    this.ctx.storage.sql.exec(
      `INSERT INTO agent_memory_entries
        (agent_id, tick, kind, content, tokens, first_tick, last_tick, repeat_count, fingerprint)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      agentId,
      tick,
      boundedKind,
      bounded,
      estimateMemoryTokens(bounded),
      Math.min(firstTick, tick),
      tick,
      Math.max(1, repeatCount),
      fingerprint,
    );
    this.compactAgentMemory(agentId);
  }

  private seedAgentMemories(world: WorldState): void {
    for (const agent of world.agents) {
      const total = this.memoryTotal(agent.id);
      if (total.entries > 0 || this.memorySummary(agent.id)) continue;
      this.appendAgentMemory(
        agent.id,
        world.tick,
        "continuity",
        `Persistent memory began at T${world.tick}; ${agent.documents.memoryMd.replace(/^# MEMORY.md\s*/u, "")}`,
      );
    }
  }

  private modelMemoryContext(agentId: string): Record<string, unknown> {
    const memory = this.readAgentMemory(agentId, 6);
    const maxChars = AGENT_MEMORY_CONTEXT_TOKENS * 3;
    const recentChars = memory.recent.reduce((total, entry) => total + entry.content.length, 0);
    return {
      estimatedTokens: memory.estimatedTokens,
      compactions: memory.compactions,
      compactedSummary: memory.summary.slice(-Math.max(0, maxChars - recentChars)),
      recentLog: memory.recent,
    };
  }

  async agentMemory(agentId: string): Promise<AgentMemoryView | undefined> {
    const world = await this.load();
    if (!world.agents.some((agent) => agent.id === agentId)) return undefined;
    return this.readAgentMemory(agentId, 18);
  }

  private diaryBaseline(world: WorldState): Record<string, unknown> {
    return {
      tick: world.tick,
      artifacts: world.artifacts.length,
      activeArtifacts: world.artifacts.filter((artifact) => artifact.health > 0.1).length,
      highestGeneration: Math.max(0, ...world.artifacts.map((artifact) => artifact.generation)),
      actionIds: world.actionLibrary.map((action) => action.id),
      metrics: {
        discoveryFrontierPerformance: world.metrics.discoveryFrontierPerformance,
        validatedInventions: world.metrics.validatedInventions,
        physicalReuseFraction: world.metrics.physicalReuseFraction,
        portfolioResilience: world.metrics.portfolioResilience,
      },
    };
  }

  private ensureDiaryState(world: WorldState): DiaryStateRow {
    const existing = this.ctx.storage.sql
      .exec<DiaryStateRow>(
        `SELECT start_tick AS startTick, next_tick AS nextTick,
                baseline_json AS baselineJson, last_error AS lastError
         FROM world_diary_state WHERE singleton = 1`,
      )
      .toArray()[0];
    if (existing) return existing;
    const baselineJson = JSON.stringify(this.diaryBaseline(world));
    const nextTick = nextWorldDiaryTick(world.tick);
    this.ctx.storage.sql.exec(
      `INSERT INTO world_diary_state
        (singleton, start_tick, next_tick, baseline_json, last_error)
       VALUES (1, ?, ?, ?, '')`,
      world.tick,
      nextTick,
      baselineJson,
    );
    return { startTick: world.tick, nextTick, baselineJson, lastError: "" };
  }

  private appendDiaryEvent(event: WorldEvent): void {
    this.ctx.storage.sql.exec(
      `INSERT OR IGNORE INTO world_diary_events (id, tick, kind, text)
       VALUES (?, ?, ?, ?)`,
      event.id,
      event.tick,
      event.kind,
      event.text.replace(/\s+/g, " ").trim().slice(0, 240),
    );
  }

  private readWorldDiary(limit = 12): WorldDiaryEntry[] {
    return this.ctx.storage.sql
      .exec<DiaryEntryRow>(
        `SELECT id, start_tick AS startTick, end_tick AS endTick,
                lines_json AS linesJson, model, created_at AS createdAt
         FROM world_diary_entries ORDER BY end_tick DESC LIMIT ?`,
        Math.max(1, Math.min(168, Math.floor(limit))),
      )
      .toArray()
      .map((row) => {
        let lines: string[] = [];
        try {
          lines = normalizeWorldDiaryLines(JSON.parse(row.linesJson));
        } catch {
          lines = [];
        }
        return {
          id: row.id,
          startTick: row.startTick,
          endTick: row.endTick,
          lines,
          model: row.model || undefined,
          createdAt: row.createdAt,
        };
      })
      .filter((entry) => entry.lines.length > 0);
  }

  async worldDiary(): Promise<{ intervalTicks: number; entries: WorldDiaryEntry[] }> {
    await this.load();
    return { intervalTicks: WORLD_DIARY_INTERVAL_TICKS, entries: this.readWorldDiary(168) };
  }

  private async load(): Promise<WorldState> {
    if (this.world) return this.world;
    const stored = await this.ctx.storage.get<WorldState>("world-v2");
    if (stored) {
      for (const agent of stored.agents) {
        if (!agent.name) agent.name = generateAgentName(`${stored.seed}:${agent.id}`);
      }
      this.world = ensureAgentOperatingSystem(stored);
    } else {
      this.world = createInitialWorld(positiveInteger(this.env.WORLD_SEED, 260826081, 0x7fff_ffff));
      // A public observatory should open on a living ecology, not an empty loading screen.
      advanceWorld(this.world, 480);
    }
    // Ticks after this one run at the configured interval; age labels read this rate history.
    this.world.tickEpochs = withTickRate(
      this.world.tickEpochs,
      this.world.tick,
      positiveInteger(this.env.ALARM_INTERVAL_MS, 1_000, 60_000),
    );
    // A cooldown belongs to the text model that triggered it; a new model starts unblocked.
    if (this.world.llm.generationModel !== TEXT_GENERATION_MODEL) {
      delete this.world.llm.generationBlockedUntil;
      this.world.llm.generationModel = TEXT_GENERATION_MODEL;
    }
    this.seedAgentMemories(this.world);
    this.ensureDiaryState(this.world);
    return this.world;
  }

  private async ensureAlarm(): Promise<void> {
    if ((await this.ctx.storage.getAlarm()) === null) {
      await this.ctx.storage.setAlarm(
        Date.now() + positiveInteger(this.env.ALARM_INTERVAL_MS, 1_000, 60_000),
      );
    }
  }

  private publicSnapshot(world: WorldState): ReturnType<typeof publicSnapshot> {
    const snapshot = publicSnapshot(world, openRouterEnabled(this.env), CLEF_MODEL);
    snapshot.diary = this.readWorldDiary(12);
    // /api/harness serves harnesses; the per-tick broadcast keeps its size.
    for (const agent of snapshot.agents) delete agent.harness;
    return snapshot;
  }

  async snapshot(): Promise<ReturnType<typeof publicSnapshot>> {
    await this.ensureAlarm();
    return this.publicSnapshot(await this.load());
  }

  async health(): Promise<Record<string, unknown>> {
    const world = await this.load();
    const metrics = calculateMetrics(world);
    const diaryState = this.ensureDiaryState(world);
    await this.ensureAlarm();
    return {
      ok: true,
      schema: world.version,
      interactionCondition: world.interactionCondition,
      interactionMechanisms: mechanismsForCondition(world.interactionCondition),
      targetAgentCount: world.targetAgentCount,
      tick: world.tick,
      agents: world.agents.length,
      artifacts: world.artifacts.length,
      llm: openRouterEnabled(this.env) ? "openrouter-assisted" : "deterministic",
      model: CLEF_MODEL,
      generationModel: TEXT_GENERATION_MODEL,
      fallbackModel: null,
      modelRoute: [CLEF_MODEL],
      lastModel: world.llm.lastModel,
      calls: world.llm.totalCalls,
      callsToday: world.llm.callsToday,
      lastError: world.llm.lastError,
      decisionParallelism: positiveInteger(this.env.LLM_PARALLELISM, 6, 6),
      nullclawPolicy: this.nullclawPolicy() !== undefined,
      actionSandbox: "nullclaw-wasm-dsl",
      actionLibrarySize: world.actionLibrary.length,
      fossils: {
        extinctSkills: world.fossils.extinctSkills,
        removedArtifacts: world.fossils.removedArtifacts,
        retainedSkillFossils: world.fossils.skills.length,
        retainedArtifactFossils: world.fossils.artifacts.length,
        artifactDecayWindowTicks: ARTIFACT_DECAY_WINDOW_TICKS,
        skillForgettingWindowTicks: SKILL_FORGETTING_WINDOW_TICKS,
      },
      activeCraftingCommitments: world.agents.filter((agent) => agent.craftingTarget).length,
      completedCrafts: world.agents.reduce((total, agent) => total + agent.crafts, 0),
      meanCuriosity:
        world.agents.reduce((total, agent) => total + agent.curiosity, 0) / world.agents.length,
      artifactFluxTrackingStartedTick: Math.min(
        world.tick,
        ...world.artifacts.map((artifact) => artifact.fluxTrackingStartedTick ?? world.tick),
      ),
      artifactFlux: {
        waterCollected: metrics.operationalWaterCollected,
        contaminationRemoved: metrics.operationalContaminationRemoved,
        reserveConsumed: metrics.operationalReserveConsumed,
        maintenanceInput: metrics.maintenanceMaterialInput,
      },
      strictlyValidatedInventions: metrics.validatedInventions,
      serviceVerifiedArtifacts: world.artifacts.filter(
        (artifact) => (artifact.serviceInspectedBy?.length ?? 0) > 0,
      ).length,
      pendingMessages: world.messages.filter((message) => message.deliveredTick === undefined)
        .length,
      deliveredMessagesRetained: world.messages.filter(
        (message) => message.deliveredTick !== undefined,
      ).length,
      livePortfolioResilience: metrics.portfolioResilience,
      serviceTrackingStartedTick: Math.min(
        world.tick,
        ...world.artifacts.map((artifact) => artifact.serviceTrackingStartedTick ?? world.tick),
      ),
      memoryTokenCapPerAgent: AGENT_MEMORY_TOKEN_CAP,
      worldDecisionIntervalMs: positiveInteger(this.env.ALARM_INTERVAL_MS, 1_000, 60_000),
      decisionsPerWorldTick: world.agents.length,
      modelMacroturnIntervalTicks: MODEL_MACROTURN_INTERVAL_TICKS,
      decisionHolds: decisionHoldStats(world),
      worldDiaryIntervalTicks: WORLD_DIARY_INTERVAL_TICKS,
      worldDiaryEntries: this.readWorldDiary(168).length,
      nextWorldDiaryTick: diaryState.nextTick,
      worldDiaryLastError: diaryState.lastError || undefined,
      heldOutAssayEndpoint: "/api/held-out-assay",
      harness: this.harnessHealth(world),
    };
  }

  private harnessHealth(world: WorldState): Record<string, unknown> {
    const config = harnessConfig(this.env);
    const state = this.ensureHarnessState(world);
    return {
      ...config,
      nextRoundTick: state.nextRoundTick,
      roundsCompleted: state.roundsCompleted,
      lastRoundError: state.lastRoundError || undefined,
      libraryEntries: this.ctx.storage.sql
        .exec<{ [key: string]: SqlStorageValue; count: number }>(
          "SELECT COUNT(*) AS count FROM harness_library",
        )
        .one().count,
      agentsWithHarness: world.agents.filter((agent) => agent.harness).length,
      endpoint: "/api/harness",
    };
  }

  async harnessReport(): Promise<HarnessReport> {
    const world = await this.load();
    const config = harnessConfig(this.env);
    const state = this.ensureHarnessState(world);
    const counts = this.ctx.storage.sql
      .exec<HarnessCountRow>(
        `SELECT interaction_condition AS condition, COUNT(*) AS count
         FROM harness_library GROUP BY interaction_condition`,
      )
      .toArray();
    const latest = parseJsonRows<LibraryEntry>(
      this.ctx.storage.sql
        .exec<JsonRow>(
          `SELECT entry_json AS json FROM harness_library
           ORDER BY created_tick DESC, id DESC LIMIT 50`,
        )
        .toArray(),
    ).map((entry) => ({
      ...libraryIndex([entry])[0],
      condition: entry.condition,
      visibility: entry.visibility,
      agentId: entry.agentId,
      createdTick: entry.createdTick,
    }));
    const rounds = parseJsonRows<HarnessRoundRow>(
      this.ctx.storage.sql
        .exec<JsonRow>("SELECT record_json AS json FROM harness_rounds ORDER BY seq DESC LIMIT 20")
        .toArray(),
    );
    return {
      ...config,
      interactionCondition: world.interactionCondition,
      sharedLibrary: mechanismsForCondition(world.interactionCondition).skillLibrary,
      nextRoundTick: state.nextRoundTick,
      roundsCompleted: state.roundsCompleted,
      lastRoundError: state.lastRoundError || undefined,
      library: {
        counts: Object.fromEntries(counts.map((row) => [row.condition, row.count])),
        latest,
      },
      rounds,
      agents: world.agents.flatMap(({ id, name, harness }) =>
        harness
          ? [
              {
                id,
                name,
                revision: harness.revision,
                origin: harness.origin,
                roundId: harness.roundId,
                adoptedTick: harness.adoptedTick,
                components: harnessComponentCounts(harness),
              },
            ]
          : [],
      ),
    };
  }

  private ensureHarnessState(world: WorldState): HarnessStateRow {
    const existing = this.ctx.storage.sql
      .exec<HarnessStateRow>(
        `SELECT next_round_tick AS nextRoundTick, rounds_completed AS roundsCompleted,
                last_round_error AS lastRoundError
         FROM harness_state WHERE singleton = 1`,
      )
      .toArray()[0];
    if (existing) return existing;
    const nextRoundTick = world.tick + 1;
    this.ctx.storage.sql.exec(
      `INSERT INTO harness_state (singleton, next_round_tick, rounds_completed, last_round_error)
       VALUES (1, ?, 0, '')`,
      nextRoundTick,
    );
    return { nextRoundTick, roundsCompleted: 0, lastRoundError: "" };
  }

  private readHarnessLibrary(condition: string): LibraryEntry[] {
    return parseJsonRows<LibraryEntry>(
      this.ctx.storage.sql
        .exec<JsonRow>(
          `SELECT entry_json AS json FROM harness_library
           WHERE interaction_condition = ? ORDER BY created_tick, id`,
          condition,
        )
        .toArray(),
    );
  }

  private storeHarnessEntry(entry: LibraryEntry): void {
    this.ctx.storage.sql.exec(
      `INSERT OR REPLACE INTO harness_library
        (id, interaction_condition, created_tick, entry_json)
       VALUES (?, ?, ?, ?)`,
      entry.id,
      entry.condition,
      entry.createdTick,
      JSON.stringify(entry),
    );
    const entries = this.readHarnessLibrary(entry.condition);
    const kept = new Set(boundLibrary(entries).map((row) => row.id));
    for (const row of entries)
      if (!kept.has(row.id))
        this.ctx.storage.sql.exec("DELETE FROM harness_library WHERE id = ?", row.id);
  }

  private storeHarnessRound(row: HarnessRoundRow): void {
    this.ctx.storage.sql.exec(
      "INSERT INTO harness_rounds (tick, agent_id, record_json) VALUES (?, ?, ?)",
      row.tick,
      row.agentId,
      JSON.stringify(row),
    );
    this.ctx.storage.sql.exec(
      "DELETE FROM harness_rounds WHERE seq <= (SELECT MAX(seq) FROM harness_rounds) - ?",
      HARNESS_ROUND_ROWS,
    );
  }

  /** Picks the agent for a due, affordable round and moves the scheduler one interval on. */
  private harnessRoundAgent(
    world: WorldState,
    agents: Agent[],
    candidateTick: number,
    config: HarnessConfig,
    dailyLimit: number,
  ): string | undefined {
    if (!config.enabled) return undefined;
    const state = this.ensureHarnessState(world);
    const skip = roundSkipReason({
      config,
      tick: candidateTick,
      nextRoundTick: state.nextRoundTick,
      callsToday: world.llm.callsToday,
      dailyLimit,
      decisionBlockedUntil: world.llm.decisionBlockedUntil,
      generationBlockedUntil: world.llm.generationBlockedUntil,
      now: Date.now(),
    });
    if (skip) return undefined;
    // Rounds start from H0, so openness is judged on the routine question set.
    const agent = pickRoundAgent(agents, (candidate) =>
      decisionIsOpen({
        ...decisionObservation(world, candidate),
        scheduledDecisionTick: candidateTick,
      }),
    );
    if (!agent) return undefined;
    this.ctx.storage.sql.exec(
      "UPDATE harness_state SET next_round_tick = ? WHERE singleton = 1",
      nextRoundTickAfter(candidateTick, config.intervalTicks),
    );
    return agent.id;
  }

  /** Runs one Harness² round for a due agent. It never throws: a failure comes back as an
   * error, and the caller makes the routine decision instead. */
  private async runHarnessRound(
    world: WorldState,
    agentId: string,
    decisionTick: number,
    state: Record<string, unknown>,
    config: HarnessConfig,
    dailyLimit: number,
  ): Promise<HarnessRoundOutcome> {
    const roundId = harnessRoundId(decisionTick, agentId);
    const usage = { calls: 0, cost: 0 };
    const deadline = Date.now() + ROUND_DEADLINE_MS;
    // Each stage and decision request counts against the daily cap like a routine call. A
    // retryable error ends the round, so the cap, a cooldown, the deadline, or a quota error
    // aborts it at once. A quota error leaves the cooldown to the routine fallback: if that
    // call succeeds, the round's error never pauses world time.
    const clef: ClefClient = {
      decide: async (requestState, questions) => {
        // A call may not outlive the deadline, so a round holds the tick at most about 30 s.
        const remainingMs = deadline - Date.now();
        if (remainingMs < 1_000)
          throw new ClefDecisionError(
            `Harness round passed its ${ROUND_DEADLINE_MS / 1000}-second deadline`,
            true,
          );
        if ((world.llm.decisionBlockedUntil ?? 0) > Date.now())
          throw new ClefDecisionError("Clef decisions are on cooldown", true);
        if (world.llm.callsToday >= dailyLimit)
          throw new ClefDecisionError("Daily model limit reached", true);
        world.llm.callsToday += 1;
        world.llm.totalCalls += 1;
        usage.calls += 1;
        try {
          const transport = createClefClient(
            this.env.OPENROUTER_API_KEY!,
            fetch,
            Math.min(12_000, remainingMs),
          );
          const response = await transport.decide(requestState, questions);
          world.llm.totalCost += response.cost;
          usage.cost += response.cost;
          return response;
        } catch (error) {
          if (error instanceof ClefDecisionError && (error.status === 402 || error.status === 429))
            throw new ClefDecisionError(error.message, true, error.status, error.retryAfterMs);
          throw error;
        }
      },
    };
    let cue = "";
    try {
      const wired = createRoundDeps({
        world,
        agentId,
        decisionTick,
        clef,
        observation: state,
        library: this.readHarnessLibrary(world.interactionCondition),
      });
      cue = wired.cue;
      const result = await runImprovementRound(
        {
          roundId,
          agentId,
          tick: decisionTick,
          condition: world.interactionCondition,
          mode: config.mode,
          k: config.k,
          base: baseHarness(),
          seed: roundSeed(world.seed, agentId, decisionTick),
        },
        wired.deps,
      );
      return { roundId, cue, calls: usage.calls, cost: usage.cost, result };
    } catch (error) {
      console.error("harness round failed", error);
      return {
        roundId,
        cue,
        calls: usage.calls,
        cost: usage.cost,
        error: error instanceof Error ? error.message : "harness round failed",
      };
    }
  }

  /** Adopts a round's harness for the agent's routine macroturns, or records why it failed. */
  private recordHarnessRound(
    world: WorldState,
    agentId: string,
    tick: number,
    round: HarnessRoundOutcome,
    config: HarnessConfig,
  ): void {
    const agent = world.agents.find((candidate) => candidate.id === agentId);
    if (!agent) return;
    if (round.result) {
      agent.harness = adoptedAgentHarness(agent.harness, round.result, tick);
      addEvent(
        world,
        "decision",
        harnessEventText(agent.name, round.result),
        agent.x,
        agent.y,
        tick,
      );
    }
    try {
      if (round.result?.entry) this.storeHarnessEntry(round.result.entry);
      this.storeHarnessRound(
        round.result
          ? // Report the requests charged to the daily cap. record.calls also counts decide()
            // calls that the harness answered in full without sending a request.
            { ...harnessRoundRow(round.result, agent.name, config), calls: round.calls }
          : failedHarnessRoundRow({
              roundId: round.roundId,
              tick,
              agentId,
              agentName: agent.name,
              cue: round.cue,
              config,
              calls: round.calls,
              cost: round.cost,
              error: round.error ?? "harness round failed",
            }),
      );
      if (round.result)
        this.ctx.storage.sql.exec(
          `UPDATE harness_state SET rounds_completed = rounds_completed + 1, last_round_error = ''
           WHERE singleton = 1`,
        );
      else
        this.ctx.storage.sql.exec(
          "UPDATE harness_state SET last_round_error = ? WHERE singleton = 1",
          (round.error ?? "harness round failed").replace(/\s+/g, " ").trim().slice(0, 160),
        );
    } catch (error) {
      // The library and round log are records; failing to write them must not stop world time.
      console.error("harness round persistence failed", error);
    }
  }

  async heldOutAssay(): Promise<ReturnType<typeof runHeldOutAssay>> {
    return runHeldOutAssay(await this.load());
  }

  private hierarchyHistory(): HierarchyHistoryStore {
    return (this.hierarchyStore ??= new HierarchyHistoryStore(this.ctx.storage.sql));
  }

  private recordHierarchy(world: WorldState): void {
    try {
      this.hierarchyHistory().maybeRecord(world);
    } catch (error) {
      // Measurement is observer-only and must never hold back world time.
      console.error("hierarchy snapshot failed", error);
    }
  }

  async hierarchy(): Promise<HierarchyApiResponse> {
    const world = await this.load();
    this.recordHierarchy(world);
    return this.hierarchyHistory().response(world);
  }

  async fetch(request: Request): Promise<Response> {
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket")
      return new Response("Expected WebSocket", { status: 426 });
    await this.ensureAlarm();
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    this.ctx.acceptWebSocket(server);
    server.send(JSON.stringify(await this.snapshot()));
    return new Response(null, { status: 101, webSocket: client });
  }

  async alarm(): Promise<void> {
    try {
      const world = await this.load();
      const previousMessages = new Set(world.messages.map((message) => message.id));
      const previousDeliveredMessages = new Set(
        world.messages
          .filter((message) => message.deliveredTick !== undefined)
          .map((message) => message.id),
      );
      const previousEvents = new Set(world.events.map((event) => event.id));
      const candidateTick = world.tick + 1;
      const canAdvance = await this.maybeAskModel(world, candidateTick);
      if (canAdvance) advanceWorld(world, 1);
      for (const message of world.messages.filter(
        (candidate) => !previousMessages.has(candidate.id),
      )) {
        this.appendAgentMemory(
          message.fromId,
          message.tick,
          "said",
          `Said to ${message.toId}: “${message.text}”`,
        );
      }
      for (const message of world.messages.filter(
        (candidate) =>
          candidate.deliveredTick !== undefined && !previousDeliveredMessages.has(candidate.id),
      )) {
        this.appendAgentMemory(
          message.toId,
          message.deliveredTick!,
          "heard",
          `Heard ${message.fromId}: “${message.text}”`,
        );
      }
      for (const event of world.events.filter((candidate) => !previousEvents.has(candidate.id))) {
        this.appendDiaryEvent(event);
        const agent = world.agents.find((candidate) => event.text.startsWith(`${candidate.name} `));
        if (agent) this.appendAgentMemory(agent.id, event.tick, event.kind, event.text);
      }
      await this.maybeWriteWorldDiary(world);
      await this.ctx.storage.put("world-v2", world);
      const snapshot = this.publicSnapshot(world);
      const payload = JSON.stringify(encodeSnapshotFrame(snapshot, this.sentTerrain));
      this.sentTerrain = { tick: snapshot.tick, terrain: snapshot.terrain };
      for (const socket of this.ctx.getWebSockets()) {
        try {
          socket.send(payload);
        } catch {
          socket.close(1011, "snapshot delivery failed");
        }
      }
      this.recordHierarchy(world);
    } finally {
      // Keep the world waking even when model, persistence, or socket delivery fails.
      await this.ctx.storage.setAlarm(
        Date.now() + positiveInteger(this.env.ALARM_INTERVAL_MS, 1_000, 60_000),
      );
    }
  }

  webSocketMessage(socket: WebSocket, message: string | ArrayBuffer): void {
    if (message === "ping") socket.send("pong");
  }

  private nullclawPolicy(): PolicyExports | undefined {
    if (this.policy) return this.policy;
    try {
      const instance = new WebAssembly.Instance(agentCore);
      this.policy = instance.exports as PolicyExports;
      return this.policy;
    } catch {
      return undefined;
    }
  }

  private async maybeAskModel(world: WorldState, candidateTick: number): Promise<boolean> {
    const dueAgents = decisionAgentsDue(world, candidateTick);
    if (!dueAgents.length) return true;
    if (!openRouterEnabled(this.env)) {
      world.llm.lastError = `${dueAgents.length} decisions waiting · OpenRouter disabled`;
      return false;
    }
    const today = new Date().toISOString().slice(0, 10);
    if ((world.llm.decisionBlockedUntil ?? 0) > Date.now()) return false;
    if (world.llm.callDay !== today) {
      world.llm.callDay = today;
      world.llm.callsToday = 0;
    }
    const dailyLimit = positiveInteger(this.env.MAX_LLM_CALLS_PER_DAY, 21_600, 500_000);
    const remaining = dailyLimit - world.llm.callsToday;
    if (remaining <= 0) {
      world.llm.lastError = `${dueAgents.length} decisions waiting · daily model limit reached`;
      return false;
    }

    // Six matches Cloudflare's simultaneous outbound-connection ceiling.
    // Fixed phases schedule at most two agents per tick. Requests share one
    // candidate tick, then apply in stable agent order so
    // provider response timing cannot change simulation ordering.
    const parallelism = Math.min(positiveInteger(this.env.LLM_PARALLELISM, 6, 6), remaining);
    const agents = dueAgents.slice(0, parallelism);
    for (const agent of agents) deliverMessagesDue(world, agent.id, candidateTick);
    const learning = harnessConfig(this.env);
    const roundAgentId = this.harnessRoundAgent(world, agents, candidateTick, learning, dailyLimit);
    const policyCore = this.nullclawPolicy();
    const outcomes = await Promise.all(
      agents.map(async (agent) => {
        const base = decisionObservation(world, agent);
        const observation = {
          ...base,
          // A create goal needs text generation; while it is on cooldown, Clef must not be
          // forced into a goal whose decision would be discarded.
          creativeSessionEligible:
            base.creativeSessionEligible === true &&
            (world.llm.generationBlockedUntil ?? 0) <= Date.now(),
          scheduledDecisionTick: candidateTick,
          longTermMemory: this.modelMemoryContext(agent.id),
        };
        const serialized = JSON.stringify(observation);
        const localTile = world.terrain[agent.y * 96 + agent.x];
        const hazardPercent = Math.round((localTile?.contamination ?? 0) * 100);
        const policy =
          policyCore?.choose_policy(
            serialized.length,
            hazardPercent,
            agent.directive.goal === "build" && agent.builds === 0 ? 3 : 0,
            world.metrics.forkDepth,
          ) ?? 0;
        const policyLabel = policy === 2 ? "urgent" : policy === 1 ? "detailed" : "concise";
        // With learning off the stored harness stays inert, and requests are exactly H0's.
        const clefOptions: ClefHarnessOptions | undefined =
          learning.enabled && agent.harness
            ? {
                harness: agent.harness,
                features: situationFeatures(world, agent),
                knownActionIds: [...agent.knownActionIds],
              }
            : undefined;
        // A Harness² round replaces this agent's routine Clef call. When the round fails, the
        // routine decision runs in the same macroturn.
        const round =
          agent.id === roundAgentId
            ? await this.runHarnessRound(
                world,
                agent.id,
                candidateTick,
                { ...JSON.parse(serialized), nullclawPolicy: policyLabel },
                learning,
                dailyLimit,
              )
            : undefined;
        const decided = round?.result && {
          directive: round.result.directive,
          model: round.result.directive.model ?? CLEF_MODEL,
          cost: round.cost,
        };
        try {
          return {
            agentId: agent.id,
            round,
            result: await this.requestDirective(
              agent.id,
              serialized,
              policyLabel,
              world,
              clefOptions,
              decided,
            ),
          };
        } catch (error) {
          const decisionError =
            error instanceof ModelDecisionError
              ? error
              : new ModelDecisionError(
                  error instanceof Error ? error.message : "OpenRouter request failed",
                  true,
                );
          return {
            agentId: agent.id,
            round,
            error: decisionError.message,
            retryable: decisionError.retryable,
          };
        }
      }),
    );

    const errors: string[] = [];
    const degraded: string[] = [];
    let retryableFailure = agents.length < dueAgents.length;
    for (const outcome of outcomes) {
      if (outcome.round)
        this.recordHarnessRound(world, outcome.agentId, candidateTick, outcome.round, learning);
      if (!outcome.result) {
        errors.push(`${outcome.agentId}: ${outcome.error}`);
        if (outcome.retryable) retryableFailure = true;
        else
          recordFailedDecision(
            world,
            outcome.agentId,
            candidateTick,
            outcome.error ?? "invalid model decision",
          );
        continue;
      }
      const agent = world.agents.find((candidate) => candidate.id === outcome.agentId);
      const candidate = outcome.result.directive.creativeSession;
      const extensionFacilitated = Boolean(
        agent &&
        candidate &&
        validateActionProposal(candidate) &&
        policyCore?.facilitate_extension(
          agent.discoveries + agent.artifactsTouched,
          agent.knownActionIds.length,
          candidate.program.length,
          new TextEncoder().encode(candidate.algorithm).length,
        ) === 1,
      );
      const previousActivity = agent
        ? {
            startTick: Math.max(1, Math.min(agent.script.updatedTick, candidateTick - 1)),
            content: `Executed ${agent.script.icon} ${agent.script.actionId}: ${agent.script.rationale}`,
          }
        : undefined;
      const committed = applyDirective(
        world,
        outcome.agentId,
        outcome.result.directive,
        extensionFacilitated,
        candidateTick,
      );
      if (!committed) {
        errors.push(`${outcome.agentId}: validated directive could not be committed`);
        recordFailedDecision(
          world,
          outcome.agentId,
          candidateTick,
          "validated directive could not be committed",
        );
        continue;
      }
      if (previousActivity) {
        const activityTicks = candidateTick - previousActivity.startTick;
        if (activityTicks > 0)
          this.appendAgentMemory(
            outcome.agentId,
            candidateTick - 1,
            "activity",
            previousActivity.content,
            previousActivity.startTick,
            activityTicks,
          );
      }
      world.llm.lastModel = outcome.result.model;
      if (outcome.result.degraded) degraded.push(`${outcome.agentId}: ${outcome.result.degraded}`);
    }
    world.llm.lastError = errors.length
      ? `${errors.length}/${dueAgents.length} decisions failed · ${errors.at(-1)}`.slice(0, 160)
      : degraded.length
        ? `${degraded.length}/${dueAgents.length} decisions kept without text · ${degraded.at(-1)}`.slice(
            0,
            160,
          )
        : undefined;
    return !retryableFailure;
  }

  private async maybeWriteWorldDiary(world: WorldState): Promise<void> {
    const state = this.ensureDiaryState(world);
    if (world.tick < state.nextTick) return;
    if (!openRouterEnabled(this.env)) {
      this.deferWorldDiary(world.tick, "OpenRouter disabled");
      return;
    }
    if ((world.llm.generationBlockedUntil ?? 0) > Date.now()) {
      this.deferWorldDiary(world.tick, "Text generation provider is on cooldown");
      return;
    }
    const dailyLimit = positiveInteger(this.env.MAX_LLM_CALLS_PER_DAY, 21_600, 500_000);
    if (world.llm.callsToday >= dailyLimit) {
      this.deferWorldDiary(world.tick, "daily model limit reached");
      return;
    }

    const counts = Object.fromEntries(
      this.ctx.storage.sql
        .exec<DiaryEventCountRow>(
          `SELECT kind, COUNT(*) AS count FROM world_diary_events
           WHERE tick > ? AND tick <= ? GROUP BY kind`,
          state.startTick,
          world.tick,
        )
        .toArray()
        .map((row) => [row.kind, row.count]),
    );
    const recentEvents = this.ctx.storage.sql
      .exec<DiaryEventRow>(
        `SELECT tick, kind, text FROM world_diary_events
         WHERE tick > ? AND tick <= ? ORDER BY tick DESC LIMIT 80`,
        state.startTick,
        world.tick,
      )
      .toArray()
      .reverse();
    let baseline: Record<string, unknown> = {};
    try {
      baseline = JSON.parse(state.baselineJson) as Record<string, unknown>;
    } catch {
      baseline = {};
    }
    const previousActionIds = new Set(
      Array.isArray(baseline.actionIds)
        ? baseline.actionIds.filter((value): value is string => typeof value === "string")
        : [],
    );
    const newActions = world.actionLibrary
      .filter((action) => !previousActionIds.has(action.id))
      .map(({ id, name, algorithm, program }) => ({ id, name, algorithm, program }));
    const evidence = {
      interval: { startTick: state.startTick, endTick: world.tick },
      eventCounts: counts,
      recentEvents,
      newActions,
      before: baseline,
      after: this.diaryBaseline(world),
      newestArtifacts: world.artifacts.slice(-12).map((artifact) => ({
        id: artifact.id,
        generation: artifact.generation,
        parentId: artifact.parentId,
        creatorId: artifact.creatorId,
        controller: artifact.controller.action,
        performance: Math.round(artifact.performance * 1_000) / 1_000,
        uses: artifact.uses,
      })),
    };

    try {
      world.llm.callsToday += 1;
      world.llm.totalCalls += 1;
      const result = await this.requestWorldDiary(JSON.stringify(evidence), world);
      const createdAt = Date.now();
      this.ctx.storage.sql.exec(
        `INSERT INTO world_diary_entries
          (start_tick, end_tick, lines_json, model, cost, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
        state.startTick,
        world.tick,
        JSON.stringify(result.lines),
        result.model ?? "",
        result.cost,
        createdAt,
      );
      this.ctx.storage.sql.exec(
        `UPDATE world_diary_state
         SET start_tick = ?, next_tick = ?, baseline_json = ?, last_error = ''
         WHERE singleton = 1`,
        world.tick,
        nextWorldDiaryTick(world.tick),
        JSON.stringify(this.diaryBaseline(world)),
      );
      this.ctx.storage.sql.exec("DELETE FROM world_diary_events WHERE tick <= ?", world.tick);
      world.llm.totalCost += result.cost;
      world.llm.lastModel = result.model ?? world.llm.lastModel;
    } catch (error) {
      this.deferWorldDiary(
        world.tick,
        error instanceof Error ? error.message : "world diary request failed",
      );
    }
  }

  private deferWorldDiary(tick: number, reason: string): void {
    this.ctx.storage.sql.exec(
      `UPDATE world_diary_state SET next_tick = ?, last_error = ? WHERE singleton = 1`,
      tick + MODEL_MACROTURN_INTERVAL_TICKS,
      reason.replace(/\s+/g, " ").trim().slice(0, 160),
    );
  }

  private async requestWorldDiary(evidence: string, world: WorldState): Promise<ModelDiaryResult> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 12_000);
    try {
      const response = await fetch("https://openrouter.ai/api/v1/chat/completions", {
        method: "POST",
        signal: controller.signal,
        headers: {
          Authorization: "Bearer " + this.env.OPENROUTER_API_KEY,
          "Content-Type": "application/json",
          "HTTP-Referer": "https://stigmergy-world.stas6236.workers.dev",
          "X-OpenRouter-Title": "Stigmergy World Diary",
        },
        body: JSON.stringify({
          model: TEXT_GENERATION_MODEL,
          // Reasoning tokens bill as output; these short JSON replies do not need them.
          reasoning: { effort: "none" },
          session_id: "stigmergy-world-diary",
          messages: [
            {
              role: "system",
              content:
                "You are the concise observer diary for a persistent SwarmWorld-inspired simulation. Convert one authoritative trace interval into 1-5 short, readable lines. Prioritize genuinely new or evolving phenomena: newly authored bounded actions or skills, newly mapped resources, artifact growth or inheritance, adoption, collaboration, and meaningful setbacks. Use only supplied trace evidence. Distinguish events from outcomes; do not invent causes, success, novelty, or scientific validation. Omit routine repetition and bot-by-bot narration. Each line must stand alone, use plain English, and stay under 140 characters.",
            },
            { role: "user", content: `Authoritative interval evidence: ${evidence}` },
          ],
          response_format: worldDiaryResponseFormat,
          provider: { require_parameters: true },
          max_tokens: 300,
          temperature: 0.35,
        }),
      });
      let data: OpenRouterResponse;
      try {
        data = (await response.json()) as OpenRouterResponse;
      } catch {
        if (response.status === 402 || response.status === 429) {
          world.llm.generationBlockedUntil = providerCooldown(response);
          throw new ModelDecisionError(`World diary HTTP ${response.status}`, false);
        }
        throw new ModelDecisionError("World diary returned invalid response JSON", true);
      }
      if (!response.ok) {
        if (response.status === 402 || response.status === 429)
          world.llm.generationBlockedUntil = providerCooldown(response, data.error?.message);
        throw new ModelDecisionError(
          data.error?.message ?? `World diary HTTP ${response.status}`,
          response.status === 408 || response.status >= 500,
        );
      }
      const content = data.choices?.[0]?.message?.content;
      if (!content) throw new ModelDecisionError("World diary returned no content", true);
      let parsed: { lines?: unknown };
      try {
        parsed = JSON.parse(content) as { lines?: unknown };
      } catch {
        throw new ModelDecisionError("World diary was not valid JSON", false);
      }
      const lines = normalizeWorldDiaryLines(parsed.lines);
      if (!lines.length)
        throw new ModelDecisionError("World diary contained no readable lines", false);
      return { lines, model: data.model, cost: data.usage?.cost ?? 0 };
    } catch (error) {
      if (error instanceof ModelDecisionError) throw error;
      throw new ModelDecisionError(
        error instanceof Error ? error.message : "World diary transport failed",
        true,
      );
    } finally {
      clearTimeout(timeout);
    }
  }

  private async requestDirective(
    agentId: string,
    observation: string,
    policy: string,
    world: WorldState,
    clefOptions?: ClefHarnessOptions,
    decided?: Awaited<ReturnType<typeof requestClefDirective>>,
  ): Promise<ModelDirectiveResult> {
    const state = { ...JSON.parse(observation), nullclawPolicy: policy } as Record<string, unknown>;
    const countRequest = () => {
      if (world.llm.callsToday >= positiveInteger(this.env.MAX_LLM_CALLS_PER_DAY, 21_600, 500_000))
        throw new ModelDecisionError("Daily model limit reached", false);
      world.llm.callsToday += 1;
      world.llm.totalCalls += 1;
    };
    let decision: Awaited<ReturnType<typeof requestClefDirective>>;
    if (decided) {
      // A Harness² round chose this directive and already counted and paid for its calls.
      decision = decided;
    } else {
      // A harness can force every answer; then no request leaves the Worker and none counts.
      if (Object.keys(prepareClefDecision(state, clefOptions).asked).length) countRequest();
      try {
        decision = await requestClefDirective(this.env.OPENROUTER_API_KEY!, state, clefOptions);
      } catch (error) {
        if (error instanceof ClefDecisionError) {
          if (error.status === 402 || error.status === 429)
            world.llm.decisionBlockedUntil = Date.now() + error.retryAfterMs;
          throw new ModelDecisionError(error.message, error.retryable);
        }
        throw error;
      }
      world.llm.totalCost += decision.cost;
    }
    world.llm.lastModel = decision.model;
    const needsGeneration =
      decision.directive.goal === "build" ||
      (decision.directive.goal === "create" && !state.craftingTarget);
    if (!needsGeneration) return decision;
    // Text only adds names and claims. Losing it must not discard the valid Clef choice:
    // build proceeds without a specification and create falls back to exploring.
    if ((world.llm.generationBlockedUntil ?? 0) > Date.now())
      return { ...decision, degraded: "text generation on cooldown" };
    if (world.llm.callsToday >= positiveInteger(this.env.MAX_LLM_CALLS_PER_DAY, 21_600, 500_000))
      return { ...decision, degraded: "daily model limit reached" };
    countRequest();
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 12_000);
    try {
      const response = await fetch("https://openrouter.ai/api/v1/chat/completions", {
        method: "POST",
        signal: controller.signal,
        headers: {
          Authorization: `Bearer ${this.env.OPENROUTER_API_KEY}`,
          "Content-Type": "application/json",
          "HTTP-Referer": "https://stigmergy-world.stas6236.workers.dev",
          "X-OpenRouter-Title": "Stigmergy World",
        },
        body: JSON.stringify({
          model: TEXT_GENERATION_MODEL,
          // Reasoning tokens bill as output; these short JSON replies do not need them.
          reasoning: { effort: "none" },
          session_id: `stigmergy-${agentId}`,
          messages: [
            {
              role: "system",
              content:
                "You are one initially identical embodied agent in a persistent material world. This is your fixed scheduled macroturn. The activity you choose now repeats cyclically until your next AI reassessment, after the chosen hold of 1 to 8 macroturns of 60 world ticks, or earlier if the simulator wakes you. SOUL.md is policy, USER.md names the beneficiary, and MEMORY.md is fallible experience. Choose an existing actionId from availableActions and one Unicode icon. Carried water is automatically consumed when energy is low. Gathering tidal water is an emergency refill, not the default: choose it when energy is below 0.55 and water inventory is below 1.5; once water inventory reaches 3, choose an underrepresented non-water material, build, inspect, maintain, explore, craft, or create. Never choose water merely because the local tile is wet. Building is physically processed: carried fungus must reach an assay, mineral a foundry, cellulose a weave station, and chitin a grind station before construction can succeed. A pending craftingTarget is a commitment: continue goal craft or create until its missing materials are gathered and the thing is built. MaterialPurposes explains why inventory is reserved. Use goal craft with craftActionId to learn one listed craftableAction. Outside the emergency-water condition, when creativeSessionEligible is true and energy is above 0.25, choose goal create: propose one genuinely new reusable action, two physical ingredients, and a concrete purpose. Otherwise return creativeSession as null. This is a Creative Session, not instant invention. The deterministic sandbox must gather and consume both ingredients before registering the action; failed or duplicate mixes do not satisfy curiosity. New programs may compose only listed bounded primitives and cannot create resources or declare outcomes. speech must exchange one useful observed fact in one 3-8 word sentence of basic caveman telegraphic English, like 'Water low here, seek tidal.' Never use two sentences. The deterministic sandbox executes one primitive per tick and the world decides consequences. note: max 12 words.",
            },
            {
              role: "system",
              content:
                "When goal is build, artifactSpecification must contain an agent-authored name, concrete claimedFunction, physical architecture, biological inspiration, and predicted local effects. These claims do not determine function; the deterministic material test, installed controller, processing provenance, performance threshold, and behavioral novelty decide validation. For every non-build goal, return artifactSpecification as null.",
            },
            {
              role: "user",
              content: `NullClaw context policy: ${policy}. Local observation: ${observation}. Clef selected these fixed choices: ${JSON.stringify(decision.directive)}. Preserve these choices. Write the note, speech, and the requested artifact specification or creative session.`,
            },
          ],
          response_format: agentDirectiveResponseFormat,
          provider: { require_parameters: true },
          max_tokens: 1024,
          temperature: 0.72,
        }),
      });
      let data: OpenRouterResponse;
      try {
        data = (await response.json()) as OpenRouterResponse;
      } catch {
        if (response.status === 402 || response.status === 429) {
          world.llm.generationBlockedUntil = providerCooldown(response);
          throw new ModelDecisionError(`OpenRouter HTTP ${response.status}`, false);
        }
        throw new ModelDecisionError("OpenRouter returned invalid response JSON", true);
      }
      if (!response.ok) {
        if (response.status === 402 || response.status === 429)
          world.llm.generationBlockedUntil = providerCooldown(response, data.error?.message);
        const retryable =
          response.status === 408 ||
          response.status === 409 ||
          response.status === 425 ||
          response.status >= 500;
        throw new ModelDecisionError(
          data.error?.message ?? `OpenRouter HTTP ${response.status}`,
          retryable,
        );
      }
      const choice = data.choices?.[0];
      const content = choice?.message?.content;
      if (!content)
        throw new ModelDecisionError(
          choice?.error?.message ??
            `OpenRouter returned no directive (${choice?.finish_reason ?? "no choice"})`,
          true,
        );
      let parsed: Partial<AgentDirective>;
      try {
        parsed = JSON.parse(content) as Partial<AgentDirective>;
      } catch {
        throw new ModelDecisionError("OpenRouter directive was not valid JSON", false);
      }
      const creativeSession =
        parsed.creativeSession == null
          ? undefined
          : (parsed.creativeSession as CreativeSessionProposal);
      const artifactSpecification =
        parsed.artifactSpecification == null
          ? undefined
          : (parsed.artifactSpecification as ArtifactSpecification);
      // The error names each failed check so live failures can be traced to a field.
      const failedFields = Object.entries({
        goal: !isGoal(parsed.goal),
        targetMaterial: !isMaterial(parsed.targetMaterial),
        controllerAction: !isAction(parsed.controllerAction),
        actionId: typeof parsed.actionId !== "string",
        craftActionId: typeof parsed.craftActionId !== "string",
        speech: typeof parsed.speech !== "string",
        icon: !assignableActionIcons.includes(
          parsed.icon as (typeof assignableActionIcons)[number],
        ),
        artifactSpecification:
          artifactSpecification !== undefined &&
          !isArtifactSpecificationShape(artifactSpecification),
        creativeSession: creativeSession !== undefined && !isCreativeSessionShape(creativeSession),
      })
        .filter(([, failed]) => failed)
        .map(([field]) => field);
      if (failedFields.length) {
        throw new ModelDecisionError(
          `OpenRouter directive failed local schema validation: ${failedFields.join(", ")}`,
          false,
        );
      }
      world.llm.totalCost += data.usage?.cost ?? 0;
      return {
        directive: {
          ...decision.directive,
          note: String(parsed.note ?? "follow local evidence").slice(0, 120),
          artifactSpecification:
            decision.directive.goal === "build" ? artifactSpecification : undefined,
          creativeSession: decision.directive.goal === "create" ? creativeSession : undefined,
          speech: (parsed.speech as string).slice(0, 80),
        },
        model: decision.model,
        cost: decision.cost + (data.usage?.cost ?? 0),
      };
    } catch (error) {
      // Transient failures keep their retry; a definite refusal keeps the Clef choice.
      if (!(error instanceof ModelDecisionError))
        throw new ModelDecisionError(
          error instanceof Error ? error.message : "OpenRouter transport failed",
          true,
        );
      if (error.retryable) throw error;
      return { ...decision, degraded: error.message };
    } finally {
      clearTimeout(timeout);
    }
  }
}

function parseJsonRows<T>(rows: JsonRow[]): T[] {
  return rows.flatMap((row) => {
    try {
      return [JSON.parse(row.json) as T];
    } catch {
      return [];
    }
  });
}

function providerCooldown(response: Response, message = ""): number {
  if (response.status === 402 || /per.day|daily/iu.test(message)) {
    const tomorrow = new Date();
    tomorrow.setUTCHours(24, 0, 0, 0);
    return tomorrow.getTime();
  }
  const retryAfter = response.headers.get("Retry-After");
  const seconds = retryAfter === null ? NaN : Number(retryAfter);
  if (Number.isFinite(seconds)) return Date.now() + Math.max(1_000, seconds * 1_000);
  return Math.max(Date.now() + 900_000, Date.parse(retryAfter ?? "") || 0);
}

function isGoal(value: unknown): value is AgentDirective["goal"] {
  return (
    typeof value === "string" &&
    ["explore", "gather", "build", "inspect", "maintain", "craft", "create"].includes(value)
  );
}

function isMaterial(value: unknown): value is MaterialKind {
  return (
    typeof value === "string" &&
    ["water", "fungus", "mineral", "cellulose", "chitin"].includes(value)
  );
}

function isAction(value: unknown): value is ControllerAction {
  return (
    typeof value === "string" &&
    ["collect-water", "remediate", "heal", "grow", "signal"].includes(value)
  );
}

function isArtifactSpecificationShape(value: unknown): value is ArtifactSpecification {
  if (!value || typeof value !== "object") return false;
  const specification = value as Partial<ArtifactSpecification>;
  return (
    typeof specification.name === "string" &&
    specification.name.trim().length >= 2 &&
    typeof specification.claimedFunction === "string" &&
    specification.claimedFunction.trim().length >= 8 &&
    typeof specification.architecture === "string" &&
    specification.architecture.trim().length >= 8 &&
    typeof specification.bioInspiration === "string" &&
    specification.bioInspiration.trim().length >= 3 &&
    typeof specification.predictedEffects === "string" &&
    specification.predictedEffects.trim().length >= 8
  );
}

function isActionProposalShape(value: unknown): value is AgentActionProposal {
  if (!value || typeof value !== "object") return false;
  const proposal = value as Partial<AgentActionProposal>;
  return (
    typeof proposal.name === "string" &&
    typeof proposal.algorithm === "string" &&
    assignableActionIcons.includes(proposal.icon as (typeof assignableActionIcons)[number]) &&
    Array.isArray(proposal.program) &&
    proposal.program.length <= 4 &&
    proposal.program.every((step) =>
      modelActionPrimitives.includes(step as (typeof modelActionPrimitives)[number]),
    )
  );
}

function isCreativeSessionShape(value: unknown): value is CreativeSessionProposal {
  if (!isActionProposalShape(value)) return false;
  const session = value as Partial<CreativeSessionProposal>;
  return (
    Array.isArray(session.ingredients) &&
    session.ingredients.length === 2 &&
    session.ingredients.every(isMaterial) &&
    typeof session.purpose === "string" &&
    session.purpose.length <= 120
  );
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const world = env.WORLD.getByName("planet-alpha");

    if (url.pathname === "/api/snapshot" && request.method === "GET")
      return json(await world.snapshot());
    if (url.pathname === "/api/health" && request.method === "GET")
      return json(await Promise.resolve(world.health()));
    if (url.pathname === "/api/agent-memory" && request.method === "GET") {
      const agentId = url.searchParams.get("id") ?? "";
      if (!/^A\d{3}$/u.test(agentId)) return json({ error: "Invalid agent ID" }, { status: 400 });
      const memory = await world.agentMemory(agentId);
      return memory ? json(memory) : json({ error: "Agent not found" }, { status: 404 });
    }
    if (url.pathname === "/api/world-diary" && request.method === "GET")
      return json(await world.worldDiary());
    if (url.pathname === "/api/held-out-assay" && request.method === "GET")
      return json(await world.heldOutAssay());
    if (url.pathname === "/api/hierarchy" && request.method === "GET")
      return json(await world.hierarchy());
    if (url.pathname === "/api/harness" && request.method === "GET")
      return json(await world.harnessReport());
    if (url.pathname === "/api/ws") return world.fetch(request);
    if (url.pathname.startsWith("/api/") && request.method !== "GET")
      return json({ error: "Method not allowed" }, { status: 405, headers: { Allow: "GET" } });
    if (url.pathname.startsWith("/api/")) return json({ error: "Not found" }, { status: 404 });
    return env.ASSETS.fetch(request);
  },
} satisfies ExportedHandler<Env>;
