export const AGENT_MEMORY_TOKEN_CAP = 250_000;
export const AGENT_MEMORY_COMPACT_TARGET = 175_000;
export const AGENT_MEMORY_CONTEXT_TOKENS = 250;

/** Compact agent memory payload sent to models on routine decisions. */
export interface ICompactMemoryContext {
  summary?: string;
  recent: string[];
}

export interface DurableMemoryEntry {
  seq: number;
  tick: number;
  kind: string;
  content: string;
  tokens: number;
  firstTick?: number;
  lastTick?: number;
  repeatCount?: number;
}

export interface MemoryCompaction {
  summary: string;
  summaryTokens: number;
  throughSeq: number;
  removed: number;
  kept: DurableMemoryEntry[];
  totalTokens: number;
}

// Deliberately conservative for short English telemetry: three characters
// count as one token, so the persisted log stays below the advertised cap.
export function estimateMemoryTokens(value: string): number {
  return Math.max(1, Math.ceil(value.length / 3));
}

export function memoryRunKey(kind: string, content: string): string {
  return `${kind.trim().toLowerCase()}\u0000${content.replace(/\s+/g, " ").trim()}`;
}

export function collapseRepeatedMemory(
  entries: readonly DurableMemoryEntry[],
): DurableMemoryEntry[] {
  const collapsed: DurableMemoryEntry[] = [];
  for (const source of [...entries].sort((a, b) => a.seq - b.seq)) {
    const entry = {
      ...source,
      firstTick: source.firstTick ?? source.tick,
      lastTick: source.lastTick ?? source.tick,
      repeatCount: Math.max(1, source.repeatCount ?? 1),
    };
    const previous = collapsed.at(-1);
    if (
      previous &&
      memoryRunKey(previous.kind, previous.content) === memoryRunKey(entry.kind, entry.content)
    ) {
      previous.seq = entry.seq;
      previous.tick = entry.lastTick;
      previous.lastTick = entry.lastTick;
      previous.repeatCount = (previous.repeatCount ?? 1) + entry.repeatCount;
      previous.tokens = Math.max(previous.tokens, entry.tokens);
      continue;
    }
    collapsed.push(entry);
  }
  return collapsed;
}

function kindCounts(entries: DurableMemoryEntry[]): string {
  const counts = new Map<string, number>();
  for (const entry of entries)
    counts.set(entry.kind, (counts.get(entry.kind) ?? 0) + Math.max(1, entry.repeatCount ?? 1));
  return [...counts.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([kind, count]) => `${kind} ${count}`)
    .join(", ");
}

export function compactMemoryLog(
  entries: DurableMemoryEntry[],
  previousSummary = "",
  maximumTokens = AGENT_MEMORY_TOKEN_CAP,
  targetTokens = AGENT_MEMORY_COMPACT_TARGET,
): MemoryCompaction | undefined {
  const ordered = [...entries].sort((a, b) => a.seq - b.seq);
  const currentTokens = ordered.reduce((total, entry) => total + entry.tokens, 0);
  const previousTokens = previousSummary ? estimateMemoryTokens(previousSummary) : 0;
  if (currentTokens + previousTokens <= maximumTokens || ordered.length < 2) return undefined;

  let removedTokens = 0;
  let removeCount = 0;
  while (
    removeCount < ordered.length - 1 &&
    currentTokens - removedTokens + previousTokens > targetTokens
  ) {
    removedTokens += ordered[removeCount]!.tokens;
    removeCount += 1;
  }
  const removedEntries = ordered.slice(0, removeCount);
  const removedRuns = collapseRepeatedMemory(removedEntries);
  const kept = ordered.slice(removeCount);
  const first = removedEntries[0]!;
  const last = removedEntries.at(-1)!;
  const signals = removedRuns
    .filter(
      (entry) =>
        entry.kind !== "said" &&
        entry.kind !== "heard" &&
        /build|built|fork|craft|mixed|discover|repair|author|refined/i.test(entry.content),
    )
    .slice(-24)
    .map((entry) => {
      const count = Math.max(1, entry.repeatCount ?? 1);
      const range =
        count > 1 && entry.firstTick !== entry.lastTick
          ? `T${entry.firstTick}–T${entry.lastTick} ×${count}`
          : `T${entry.tick}`;
      return `- ${range} ${entry.content}`;
    })
    .join("\n");
  const summaryCharacterCap = Math.min(36_000, Math.max(48, (maximumTokens - targetTokens) * 3));
  const summaryHeader = "# COMPACTED LONG-TERM MEMORY";
  const fullSummary = [
    summaryHeader,
    previousSummary ? previousSummary.replace(/^# COMPACTED LONG-TERM MEMORY\s*/u, "").trim() : "",
    `T${first.tick}–T${last.tick}: ${removedEntries.length} memories compressed into ${removedRuns.length} runs (${kindCounts(removedRuns)}).`,
    signals ? `Durable signals:\n${signals}` : "",
  ]
    .filter(Boolean)
    .join("\n");
  const summary =
    fullSummary.length <= summaryCharacterCap
      ? fullSummary
      : `${summaryHeader}\n${fullSummary.slice(-(summaryCharacterCap - summaryHeader.length - 1))}`;
  const summaryTokens = estimateMemoryTokens(summary);
  return {
    summary,
    summaryTokens,
    throughSeq: last.seq,
    removed: removedEntries.length,
    kept,
    totalTokens: kept.reduce((total, entry) => total + entry.tokens, summaryTokens),
  };
}

const MEMORY_CHATTER_LINE = /^(?:-\s*T\d+(?:[–-]T\d+)?(?:\s*×\d+)?\s+)?(?:Heard|Said)\b/iu;

function clipMemoryLine(value: string, max: number): string {
  const clean = value.replace(/\s+/g, " ").trim();
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

/**
 * Strips legacy repetitive speech chatter (`Heard`/`Said`) and empty `Durable signals:`
 * headings from a persisted compacted summary while keeping compaction headers and
 * durable milestone lines. Idempotent so startup hygiene does zero work once clean.
 */
export function scrubMemorySummary(summary: string): string {
  if (!summary.trim()) return "";
  const rawLines = summary
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter(Boolean);
  const kept: string[] = [];
  for (let index = 0; index < rawLines.length; index += 1) {
    const line = rawLines[index]!;
    if (line === "# COMPACTED LONG-TERM MEMORY") continue;
    if (MEMORY_CHATTER_LINE.test(line)) continue;
    if (line === "Durable signals:") {
      // Only emit this section heading if at least one non-chatter signal line follows it.
      let hasSignal = false;
      for (let lookahead = index + 1; lookahead < rawLines.length; lookahead += 1) {
        const candidate = rawLines[lookahead]!;
        if (candidate === "Durable signals:" || /^T\d+[–-]T\d+:/u.test(candidate)) break;
        if (!MEMORY_CHATTER_LINE.test(candidate) && candidate !== "# COMPACTED LONG-TERM MEMORY") {
          hasSignal = true;
          break;
        }
      }
      if (!hasSignal) continue;
    }
    kept.push(line);
  }
  return kept.length > 0 ? `# COMPACTED LONG-TERM MEMORY\n${kept.join("\n")}` : "";
}

/**
 * Formats an agent's persisted summary and recent durable memories into a tight
 * model-context payload. Filters repetitive speech chatter from legacy summaries,
 * omits storage metadata (`seq`, `tokens`), and trims on line boundaries.
 */
export function formatMemoryContext(
  summary: string,
  recent: readonly DurableMemoryEntry[],
  maxChars = AGENT_MEMORY_CONTEXT_TOKENS * 3,
): ICompactMemoryContext {
  const formattedRecent = recent
    .slice(-4)
    .map((entry) => {
      const count = Math.max(1, entry.repeatCount ?? 1);
      const repeat = count > 1 ? `×${count}` : "";
      return clipMemoryLine(`T${entry.tick}${repeat} ${entry.kind}: ${entry.content}`, 110);
    })
    .filter(Boolean);
  const recentChars = formattedRecent.reduce((total, line) => total + line.length, 0);
  const summaryBudget = Math.max(0, maxChars - recentChars);
  const summaryLines = summary
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter(
      (line) =>
        Boolean(line) &&
        !line.startsWith("#") &&
        line !== "Durable signals:" &&
        !MEMORY_CHATTER_LINE.test(line),
    );
  const keptSummary: string[] = [];
  let usedChars = 0;
  for (let index = summaryLines.length - 1; index >= 0; index -= 1) {
    const line = clipMemoryLine(summaryLines[index]!, 140);
    const nextLength = usedChars + line.length + (keptSummary.length > 0 ? 1 : 0);
    if (nextLength > summaryBudget) break;
    keptSummary.unshift(line);
    usedChars = nextLength;
  }
  const summaryText = keptSummary.join("\n");
  return {
    ...(summaryText ? { summary: summaryText } : {}),
    recent: formattedRecent,
  };
}
