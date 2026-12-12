import "@hackernoon/pixel-icon-library/fonts/iconfont.css";
import "./style.css";
import "./ranking.css";
import { botPortraitSvg } from "./sim/bot-appearance";
import { advanceWorld, createInitialWorld } from "./sim/engine";
import {
  computeHierarchy,
  DEFERENCE_WEIGHTS,
  HIERARCHY_MIN_EDGES,
  HIERARCHY_MIN_TRIADS,
  HIERARCHY_NULL_SAMPLES,
  HIERARCHY_SNAPSHOT_INTERVAL_TICKS,
  type DeferenceChannel,
  type DeferenceRelation,
  type HierarchyApiResponse,
  type HierarchyHistory,
  type HierarchyHistoryPoint,
  type HierarchyReport,
  type IHierarchyChannelMetrics,
  type RankedAgent,
} from "./sim/hierarchy";
import { MAX_ARTIFACT_FOSSILS, MAX_SKILL_FOSSILS } from "./sim/pruning";
import type { WorldState } from "./sim/types";

type PageMode = "loading" | "authoritative" | "stale" | "fallback";
type ChannelFilter = "all" | DeferenceChannel;
type HistorySpanMode = "active" | "full";

const relationLabels: Record<DeferenceRelation, string> = {
  adopt: "USED",
  inspect: "MEASURED",
  maintain: "REPAIRED",
  fork: "FORKED",
  lineage: "LINEAGE",
  learn: "LEARNED",
};

const ARTIFACT_RELATIONS: ReadonlySet<DeferenceRelation> = new Set([
  "adopt",
  "inspect",
  "maintain",
  "fork",
  "lineage",
]);

const root = document.querySelector<HTMLDivElement>("#ranking")!;

root.innerHTML = `
  <section class="ranking-page">
    <nav class="ranking-nav">
      <a class="wordmark" href="/" aria-label="Stigmergy, return to the world"><span class="sigil" aria-hidden="true"><i></i><i></i><i></i></span><span>STIGMERGY</span></a>
      <div><span id="ranking-tick">TICK —</span><a class="pixel-button dark" href="/"><i class="hn hn-times"></i> RETURN TO WORLD</a></div>
    </nav>
    <section id="ranking-state" class="ranking-state" role="status" aria-live="polite">
      <i class="hn hn-spinner"></i><strong id="ranking-state-title">LOADING AUTHORITATIVE WORLD…</strong><p id="ranking-state-copy">The ranking appears after the persistent world responds.</p><button id="ranking-retry" class="pixel-button" type="button" hidden>RETRY CONNECTION</button>
    </section>
    <article id="ranking-content" class="ranking-content" hidden>
      <header class="ranking-hero">
        <div>
          <p class="eyebrow">SOCIAL STRUCTURE · MEASURED, NEVER ASSIGNED</p>
          <h1>WHO DEFERS<br><em>TO WHOM</em></h1>
          <p>Each link is an act: one bot used, measured, repaired, forked, or learned another bot’s work. Prestige follows those links, split across physical artifacts and learned skills. Nobody assigns rank, and no bot can see this page.</p>
        </div>
        <dl class="ranking-summary">
          <div><dt>DEFERENCE LINKS</dt><dd id="summary-links">—</dd><small id="summary-links-note"></small></div>
          <div><dt>PRESTIGE GINI</dt><dd id="summary-gini">—</dd><small id="summary-gini-note"></small></div>
          <div><dt>TOP 10% SHARE</dt><dd id="summary-top">—</dd><small id="summary-top-note"></small></div>
          <div><dt>TRANSITIVITY</dt><dd id="summary-transitivity">—</dd><small id="summary-transitivity-note"></small></div>
          <div><dt>RECIPROCITY</dt><dd id="summary-reciprocity">—</dd><small id="summary-reciprocity-note"></small></div>
          <div><dt>ARTIFACT GINI</dt><dd id="summary-artifacts">—</dd><small id="summary-artifacts-note"></small></div>
        </dl>
      </header>
      <p id="ranking-verdict" class="ranking-verdict"></p>

      <section class="ranking-section" aria-labelledby="ranking-history-title">
        <header>
          <div><span>OVER TIME</span><strong id="ranking-history-title">IS A HIERARCHY FORMING?</strong></div>
          <div class="ranking-header-tools">
            <div id="ranking-span-controls" class="ranking-segmented" role="group" aria-label="History time span" hidden>
              <button type="button" data-span="active" aria-pressed="true">ACTIVE SPAN</button>
              <button type="button" data-span="full" aria-pressed="false">FULL SPAN</button>
            </div>
            <small id="ranking-history-meta"></small>
          </div>
        </header>
        <div id="ranking-history" class="ranking-history"></div>
      </section>

      <section class="ranking-section" aria-labelledby="ranking-table-title">
        <header>
          <div><span>NOW</span><strong id="ranking-table-title">PRESTIGE RANKING</strong></div>
          <div class="ranking-header-tools">
            <div id="ranking-channel-controls" class="ranking-segmented" role="group" aria-label="Deference channel filter">
              <button type="button" data-channel="all" aria-pressed="true">ALL LINKS</button>
              <button type="button" data-channel="artifacts" aria-pressed="false">ARTIFACTS</button>
              <button type="button" data-channel="skills" aria-pressed="false">SKILLS</button>
            </div>
            <small id="ranking-table-meta"></small>
          </div>
        </header>
        <div id="ranking-channels" class="ranking-channels"></div>
        <div id="ranking-distribution" class="ranking-distribution"></div>
        <div id="ranking-empty" class="ranking-empty" hidden></div>
        <div class="ranking-table-wrap"><table class="ranking-table"><caption class="sr-only">Bots ordered by measured prestige</caption><thead><tr><th scope="col">RANK</th><th scope="col">BOT</th><th scope="col">PRESTIGE</th><th scope="col">DEFERRED TO BY</th><th scope="col">WHY</th><th scope="col">DEFERS TO</th><th scope="col">MADE</th><th scope="col">HEARD BY <small>NOT RANKED</small></th></tr></thead><tbody id="ranking-rows"></tbody></table></div>
        <button id="ranking-more" class="pixel-button" type="button" hidden></button>
      </section>

      <section class="ranking-notes" aria-labelledby="ranking-notes-title">
        <h2 id="ranking-notes-title">HOW TO READ THIS</h2>
        <div>
          <section><h3>THE LINKS</h3><p>A link from bot A to bot B means A acted on B’s work. Using or inspecting B’s artifact counts ${DEFERENCE_WEIGHTS.adopt}, measuring its service adds ${DEFERENCE_WEIGHTS.inspect}, and repairing it adds ${DEFERENCE_WEIGHTS.maintain}. Forking B’s artifact counts ${DEFERENCE_WEIGHTS.fork}, and older authors in that lineage get ${DEFERENCE_WEIGHTS.lineage}. Learning a skill B authored counts ${DEFERENCE_WEIGHTS.learn}, because the learner spends two gathered materials on it.</p></section>
          <section><h3>PRESTIGE</h3><p>Prestige is PageRank over those links. A link from a bot that others defer to carries more prestige than a link from a bot nobody follows. 1.00 is an equal share. A bot with no incoming links sits at the floor and gets no rank number.</p></section>
          <section><h3>ITEM-AUTHORSHIP CHANCE</h3><p>Gini, top 10% share, and transitivity are tested by shuffling authorship at the work-unit level: every artifact (with its adopters, inspectors, repairers, and forks) and every skill (with its learners) stays intact as one unit and is assigned to a random bot, ${HIERARCHY_NULL_SAMPLES} times with a fixed seed. Concentration counts as beyond chance when fewer than 5% of shuffles reach the real Gini (p < 0.05). Chance still ignores geography: a bot camped beside a busy station collects physical links without anyone choosing it.</p></section>
          <section><h3>TWO CHANNELS</h3><p>Learned skills are globally available once discovered, so a single skill can accumulate dozens of learners quickly and outweigh physical artifact work. The page measures physical artifacts (use, inspect, repair, fork, lineage) and learned skills separately as well as together so one channel cannot hide a hierarchy in the other.</p></section>
          <section><h3>LADDER OR PEER EXCHANGE</h3><p>Transitivity checks every trio whose pairs lean one way (1 = strict order, 0 = random orientation, below 0 = cycles), tested against the same item-authorship null because uneven authorship counts alone create high transitivity. Reciprocity measures the fraction of total deference weight matched in both directions: near 0% is one-way deference, while 50%+ is mutual peer exchange.</p></section>
          <section><h3>NOT ENOUGH DATA</h3><p>Below ${HIERARCHY_MIN_EDGES} links the page shows no ranking, and below ${HIERARCHY_MIN_TRIADS} fully resolved trios it shows no transitivity. A blank means the world has not produced the evidence yet; it never means zero.</p></section>
          <section><h3>SPEECH IS NOT RANKED</h3><p>Bots address the nearest bot, recipients cannot refuse a message, and nothing in the world records whether a listener acted on it. Heard-by counts stay visible for context and never feed prestige.</p></section>
          <section><h3>BOTS NEVER SEE THIS</h3><p>Rank stays out of every bot’s observation, memory, and model prompt. The measurement only reads the world, so it cannot create the hierarchy it measures.</p></section>
          <section><h3>WHAT THE WORLD FORGETS</h3><p>The world erodes dead artifacts nobody touches, bots forget skills they stop using, and a skill nobody knows goes extinct. Their links still count: the ranking reads the fossil archive, which keeps the newest ${MAX_ARTIFACT_FOSSILS} eroded artifacts and ${MAX_SKILL_FOSSILS} extinct skills, and shows archived creations alongside live ones. History keeps the first baseline snapshot and the newest quarter at native ${HIERARCHY_SNAPSHOT_INTERVAL_TICKS}-tick spacing, pruning whichever older interior snapshot leaves the smallest merged tick gap.</p></section>
        </div>
      </section>
    </article>
  </section>
`;

const tickLabel = document.querySelector<HTMLElement>("#ranking-tick")!;
const state = document.querySelector<HTMLElement>("#ranking-state")!;
const stateTitle = document.querySelector<HTMLElement>("#ranking-state-title")!;
const stateCopy = document.querySelector<HTMLElement>("#ranking-state-copy")!;
const retryButton = document.querySelector<HTMLButtonElement>("#ranking-retry")!;
const content = document.querySelector<HTMLElement>("#ranking-content")!;
const verdict = document.querySelector<HTMLElement>("#ranking-verdict")!;
const spanControls = document.querySelector<HTMLElement>("#ranking-span-controls")!;
const historyHost = document.querySelector<HTMLElement>("#ranking-history")!;
const historyMeta = document.querySelector<HTMLElement>("#ranking-history-meta")!;
const channelControls = document.querySelector<HTMLElement>("#ranking-channel-controls")!;
const channelsHost = document.querySelector<HTMLElement>("#ranking-channels")!;
const tableMeta = document.querySelector<HTMLElement>("#ranking-table-meta")!;
const distribution = document.querySelector<HTMLElement>("#ranking-distribution")!;
const empty = document.querySelector<HTMLElement>("#ranking-empty")!;
const rows = document.querySelector<HTMLElement>("#ranking-rows")!;
const moreButton = document.querySelector<HTMLButtonElement>("#ranking-more")!;

const COLLAPSED_ROWS = 25;
let mode: PageMode = "loading";
let showAllRows = false;
let activeChannel: ChannelFilter = "all";
let historySpanMode: HistorySpanMode = "active";
let latest: { report: HierarchyReport; history?: HierarchyHistory } | undefined;
let fallbackWorld: WorldState | undefined;
let fallbackTimer: number | undefined;

function escapeHtml(value: string): string {
  const element = document.createElement("span");
  element.textContent = value;
  return element.innerHTML;
}

function text(id: string, value: string): void {
  const element = document.querySelector<HTMLElement>(`#${id}`);
  if (element) element.textContent = value;
}

const fixed = (value: number | undefined, digits = 2) =>
  value === undefined ? "—" : value.toFixed(digits);
const percent = (value: number | undefined) =>
  value === undefined ? "—" : `${Math.round(value * 100)}%`;

function renderState(): void {
  const showBanner = mode !== "authoritative";
  state.hidden = !showBanner;
  state.classList.toggle("compact", Boolean(latest));
  retryButton.hidden = mode !== "fallback" && mode !== "stale";
  content.hidden = !latest;
  if (mode === "loading") {
    stateTitle.textContent = "LOADING AUTHORITATIVE WORLD…";
    stateCopy.textContent = "The ranking appears after the persistent world responds.";
  } else if (mode === "fallback") {
    stateTitle.textContent = "LOCAL FALLBACK";
    stateCopy.textContent =
      "The persistent world did not answer. This ranking comes from a local simulation in your browser, and history is unavailable.";
  } else if (mode === "stale") {
    stateTitle.textContent = "CONNECTION LOST";
    stateCopy.textContent = `Showing the last ranking received, from tick ${latest?.report.tick.toLocaleString() ?? "—"}.`;
  }
}

function renderSummary(report: HierarchyReport): void {
  const { metrics } = report;
  const nullModel = metrics.nullModel;
  const artifacts = metrics.channels?.artifacts;
  text("summary-links", metrics.deferenceEdges.toLocaleString());
  text(
    "summary-links-note",
    `${metrics.deferringAgents} BOTS DEFER · ${metrics.deferredToAgents} RECEIVE`,
  );
  text("summary-gini", fixed(metrics.prestigeGini));
  text(
    "summary-gini-note",
    nullModel
      ? `CHANCE ≤ ${nullModel.giniP95.toFixed(2)} · p = ${nullModel.giniPValue.toFixed(2)}`
      : "INSUFFICIENT DATA",
  );
  text("summary-top", percent(metrics.topDecileShare));
  text(
    "summary-top-note",
    nullModel ? `CHANCE ≤ ${percent(nullModel.topDecileP95)}` : "INSUFFICIENT DATA",
  );
  text("summary-transitivity", fixed(metrics.transitivity));
  text(
    "summary-transitivity-note",
    metrics.transitivity === undefined
      ? `INSUFFICIENT DATA · ${metrics.completeTriads} TRIOS`
      : nullModel?.transitivityP95 !== undefined
        ? `CHANCE ≤ ${nullModel.transitivityP95.toFixed(2)} · p = ${nullModel.transitivityPValue!.toFixed(2)}`
        : `${metrics.transitiveTriads.toLocaleString()} / ${metrics.completeTriads.toLocaleString()} TRIOS ORDERED`,
  );
  text("summary-reciprocity", percent(metrics.reciprocity));
  text(
    "summary-reciprocity-note",
    (metrics.directedPairs ?? 0) > 0
      ? `${(metrics.mutualPairs ?? 0).toLocaleString()} / ${(metrics.directedPairs ?? 0).toLocaleString()} PAIRS MUTUAL`
      : "NO LINKS YET",
  );
  text("summary-artifacts", fixed(artifacts?.prestigeGini));
  text(
    "summary-artifacts-note",
    artifacts?.nullModel
      ? `CHANCE ≤ ${artifacts.nullModel.giniP95.toFixed(2)} · p = ${artifacts.nullModel.giniPValue.toFixed(2)} · RECIP ${percent(artifacts.reciprocity)}`
      : `INSUFFICIENT DATA · ${artifacts?.edges ?? 0} LINKS`,
  );
}

function verdictMarkup(report: HierarchyReport): string {
  const { metrics } = report;
  if (metrics.insufficient.concentration || !metrics.nullModel) {
    return `<b>INSUFFICIENT DATA</b> ${escapeHtml(metrics.insufficient.concentration ?? "no concentration measure")}. The page will rank bots once the world produces enough links.`;
  }
  const nullModel = metrics.nullModel;
  const artifacts = metrics.channels?.artifacts;
  const skills = metrics.channels?.skills;
  const giniText = `Overall Prestige Gini is ${fixed(metrics.prestigeGini)} against item-authorship chance ≤ ${nullModel.giniP95.toFixed(2)} (p = ${nullModel.giniPValue.toFixed(2)}).`;

  let orderText: string;
  if (metrics.transitivity === undefined) {
    orderText = "Too few resolved trios to test ordering.";
  } else if (metrics.reciprocity !== undefined && metrics.reciprocity >= 0.4) {
    const transChance =
      nullModel.transitivityP95 !== undefined
        ? ` (${nullModel.transitivityExceedsChance ? "above" : "within"} item-authorship chance ≤ ${nullModel.transitivityP95.toFixed(2)})`
        : "";
    orderText = `${percent(metrics.reciprocity)} of deference weight is mutual peer exchange, with transitivity ${fixed(metrics.transitivity)}${transChance}.`;
  } else if (
    metrics.transitivity >= 0.5 &&
    (nullModel.transitivityExceedsChance === undefined || nullModel.transitivityExceedsChance)
  ) {
    orderText = `Deference also runs mostly one way down a ladder (reciprocity ${percent(metrics.reciprocity)}, transitivity ${fixed(metrics.transitivity)}${nullModel.transitivityP95 !== undefined ? ` vs chance ≤ ${nullModel.transitivityP95.toFixed(2)}` : ""}).`;
  } else {
    orderText = `Reciprocity is ${percent(metrics.reciprocity)} and transitivity is ${fixed(metrics.transitivity)}${nullModel.transitivityP95 !== undefined ? ` (chance ≤ ${nullModel.transitivityP95.toFixed(2)})` : ""}.`;
  }

  if (nullModel.exceedsChance) {
    return `<b class="signal">CONCENTRATED BEYOND CHANCE</b> ${giniText} A few bots collect more deference than random work-unit authorship would produce. ${orderText}`;
  }

  if (artifacts?.nullModel?.exceedsChance) {
    const skillNote = skills?.nullModel
      ? `Learned skills (${percent(skills.weightShare)} of weight) sit within chance (Gini ${fixed(skills.prestigeGini)} vs ≤ ${skills.nullModel.giniP95.toFixed(2)}, p = ${skills.nullModel.giniPValue.toFixed(2)}, reciprocity ${percent(skills.reciprocity)}).`
      : `Learned skills account for ${percent(skills?.weightShare)} of weight.`;
    const artTrans =
      artifacts.transitivity !== undefined && artifacts.nullModel.transitivityP95 !== undefined
        ? `, transitivity ${fixed(artifacts.transitivity)} vs ≤ ${artifacts.nullModel.transitivityP95.toFixed(2)}`
        : "";
    return `<b class="signal">ARTIFACT HIERARCHY · SKILLS AT CHANCE</b> ${giniText} ${skillNote} Physical artifacts (${percent(artifacts.weightShare)} of weight) genuinely concentrate beyond chance (Gini ${fixed(artifacts.prestigeGini)} vs ≤ ${artifacts.nullModel.giniP95.toFixed(2)}, p = ${artifacts.nullModel.giniPValue.toFixed(2)}, reciprocity ${percent(artifacts.reciprocity)}${artTrans}).`;
  }

  return `<b>WITHIN CHANCE</b> ${giniText} Deference is no more concentrated than random work-unit authorship would produce. ${orderText}`;
}

interface IChartSeries {
  label: string;
  className: string;
  values: Array<number | undefined>;
  breakBeforeIndices?: ReadonlySet<number>;
}

interface IHistoryGapInfo {
  gapIndices: Set<number>;
  activeStartIndex?: number;
  maxGapTicks: number;
}

/**
 * Detect thinning discontinuities in a sorted tick series so charts do not
 * draw misleading solid lines across multi-hundred-thousand-tick voids.
 */
function analyzeHistoryGaps(ticks: readonly number[]): IHistoryGapInfo {
  const gapIndices = new Set<number>();
  if (ticks.length < 3) return { gapIndices, maxGapTicks: 0 };
  const deltas: number[] = [];
  for (let i = 1; i < ticks.length; i += 1) {
    const dt = ticks[i]! - ticks[i - 1]!;
    if (dt > 0) deltas.push(dt);
  }
  if (!deltas.length) return { gapIndices, maxGapTicks: 0 };
  deltas.sort((a, b) => a - b);
  const medianStep = deltas[Math.floor(deltas.length / 2)]!;
  const threshold = Math.max(100_000, medianStep * 20);
  const totalSpan = Math.max(1, ticks.at(-1)! - ticks[0]!);
  let activeStartIndex: number | undefined;
  let maxGapTicks = 0;
  for (let i = 1; i < ticks.length; i += 1) {
    const dt = ticks[i]! - ticks[i - 1]!;
    if (dt > threshold) {
      gapIndices.add(i);
      if (dt > maxGapTicks) maxGapTicks = dt;
      if ((ticks[i]! - ticks[0]!) / totalSpan > 0.25 && ticks.length - i >= 2) {
        activeStartIndex = i;
      }
    }
  }
  return { gapIndices, activeStartIndex, maxGapTicks };
}

/** Charts take their real pixel width, so 10px labels stay 10px at any size. */
function chartSvg(
  width: number,
  ticks: number[],
  series: IChartSeries[],
  domain: [number, number],
  references: Array<{ value: number; label: string }>,
  format: (value: number) => string,
  label: string,
  gapIndices: ReadonlySet<number>,
): string {
  const height = 180;
  const left = 46;
  const right = 14;
  const top = 12;
  const bottom = 26;
  const [low, high] = domain[1] > domain[0] ? domain : [domain[0], domain[0] + 1];
  const first = ticks[0] ?? 0;
  const last = ticks.at(-1) ?? first;
  const x = (tick: number) =>
    last === first
      ? (left + width - right) / 2
      : left + ((tick - first) / (last - first)) * (width - left - right);
  const y = (value: number) => top + (1 - (value - low) / (high - low)) * (height - top - bottom);
  const grid = [low, (low + high) / 2, high]
    .map(
      (value) =>
        `<line class="grid" x1="${left}" x2="${width - right}" y1="${y(value)}" y2="${y(value)}"/><text class="axis" x="${left - 6}" y="${y(value) + 3}" text-anchor="end">${format(value)}</text>`,
    )
    .join("");
  const refs = references
    .filter((reference) => reference.value >= low && reference.value <= high)
    .map(
      (reference) =>
        `<line class="reference" x1="${left}" x2="${width - right}" y1="${y(reference.value)}" y2="${y(reference.value)}"/><text class="reference-label" x="${width - right - 2}" y="${y(reference.value) - 4}" text-anchor="end">${reference.label}</text>`,
    )
    .join("");
  const lines = series
    .map((line) => {
      let path = "";
      let bridgePath = "";
      let prevPoint: { px: number; py: number } | undefined;
      let pen = false;
      const marks: string[] = [];
      line.values.forEach((value, position) => {
        if (value === undefined || !Number.isFinite(value)) {
          pen = false;
          prevPoint = undefined;
          return;
        }
        const px = x(ticks[position]!);
        const py = y(Math.min(high, Math.max(low, value)));
        const isGap = gapIndices.has(position);
        const isVersionBreak = line.breakBeforeIndices?.has(position) ?? false;
        if (isGap && prevPoint && !isVersionBreak) {
          bridgePath += `M${prevPoint.px.toFixed(1)} ${prevPoint.py.toFixed(1)} L${px.toFixed(1)} ${py.toFixed(1)} `;
          pen = false;
        } else if (isVersionBreak) {
          pen = false;
        }
        path += `${pen ? "L" : "M"}${px.toFixed(1)} ${py.toFixed(1)} `;
        pen = true;
        prevPoint = { px, py };
        const isolatedBeforeGap =
          (position === 0 && gapIndices.has(1)) ||
          (gapIndices.has(position) &&
            (position + 1 === line.values.length || gapIndices.has(position + 1)));
        if (line.values.length <= 48 || position === line.values.length - 1 || isolatedBeforeGap) {
          marks.push(
            `<rect x="${(px - 2.5).toFixed(1)}" y="${(py - 2.5).toFixed(1)}" width="5" height="5"/>`,
          );
        }
      });
      return `<g class="series ${line.className}">${bridgePath ? `<path class="gap-bridge" d="${bridgePath.trim()}"/>` : ""}${path ? `<path d="${path.trim()}"/>` : ""}${marks.join("")}</g>`;
    })
    .join("");
  const xLabels =
    ticks.length > 1
      ? `<text class="axis" x="${left}" y="${height - 8}">T${first.toLocaleString()}</text><text class="axis" x="${width - right}" y="${height - 8}" text-anchor="end">T${last.toLocaleString()}</text>`
      : `<text class="axis" x="${(left + width - right) / 2}" y="${height - 8}" text-anchor="middle">T${first.toLocaleString()}</text>`;
  return `<svg viewBox="0 0 ${width} ${height}" role="img" aria-label="${escapeHtml(label)}">${grid}${refs}${lines}${xLabels}</svg>`;
}

function chartCard(
  title: string,
  note: string,
  svg: string,
  legend: Array<{ label: string; className: string }>,
  wide = false,
): string {
  return `<figure class="ranking-chart${wide ? " wide" : ""}"><figcaption><strong>${title}</strong><span>${note}</span></figcaption>${svg}<div class="ranking-legend">${legend.map((item) => `<span class="${item.className}"><i></i>${item.label}</span>`).join("")}</div></figure>`;
}

function leaderRuns(points: HierarchyHistoryPoint[]): string {
  const runs: Array<{ id: string; count: number }> = [];
  for (const point of points) {
    const id = point.leaders[0]?.id;
    if (!id) continue;
    const last = runs.at(-1);
    if (last?.id === id) last.count += 1;
    else runs.push({ id, count: 1 });
  }
  if (!runs.length) return "No snapshot has had a ranked leader yet.";
  const changes = runs.length - 1;
  const recent = runs.slice(-5);
  return `${changes === 0 ? "One leader so far" : `${changes} leadership ${changes === 1 ? "change" : "changes"}`}: ${recent
    .map((run) => `${escapeHtml(run.id)} ×${run.count}`)
    .join(" → ")}${runs.length > recent.length ? " (latest five)" : ""}.`;
}

function renderHistory(history: HierarchyHistory | undefined, report: HierarchyReport): void {
  if (!history) {
    spanControls.hidden = true;
    historyMeta.textContent = "UNAVAILABLE IN LOCAL FALLBACK";
    historyHost.innerHTML = `<p class="ranking-quiet">History lives in the persistent world, which records a snapshot every ${HIERARCHY_SNAPSHOT_INTERVAL_TICKS} ticks. This page could not reach it, so it shows only the local ranking below.</p>`;
    return;
  }
  const allPoints = history.points;
  const nextTick = (allPoints.at(-1)?.tick ?? report.tick) + history.intervalTicks;
  historyMeta.textContent = allPoints.length
    ? `TRACKING SINCE T${(history.startedTick ?? allPoints[0]!.tick).toLocaleString()} · ${allPoints.length} SNAPSHOT${allPoints.length === 1 ? "" : "S"} · EVERY ${history.intervalTicks} TICKS · NEXT T${nextTick.toLocaleString()}`
    : "NO SNAPSHOTS YET";
  if (!allPoints.length) {
    spanControls.hidden = true;
    historyHost.innerHTML = `<p class="ranking-quiet">The first snapshot is written on the next world tick.</p>`;
    return;
  }

  const allTicks = allPoints.map((point) => point.tick);
  const gapInfo = analyzeHistoryGaps(allTicks);
  const hasEarlyVoid = gapInfo.activeStartIndex !== undefined;
  spanControls.hidden = !hasEarlyVoid;
  for (const button of spanControls.querySelectorAll<HTMLButtonElement>("button[data-span]")) {
    button.setAttribute("aria-pressed", String(button.dataset.span === historySpanMode));
  }

  const viewPoints =
    hasEarlyVoid && historySpanMode === "active"
      ? allPoints.slice(gapInfo.activeStartIndex)
      : allPoints;
  const ticks = viewPoints.map((point) => point.tick);
  const viewGaps = analyzeHistoryGaps(ticks).gapIndices;

  const nullVersionBreaks = new Set<number>();
  for (let i = 1; i < viewPoints.length; i += 1) {
    if (viewPoints[i]!.nullModelVersion !== viewPoints[i - 1]!.nullModelVersion) {
      nullVersionBreaks.add(i);
    }
  }

  let bannerText = "";
  if (hasEarlyVoid && historySpanMode === "active") {
    const baselinePoint = allPoints[0]!;
    bannerText = `<p class="ranking-quiet">Showing ${viewPoints.length} continuous snapshots (T${ticks[0]!.toLocaleString()}–T${ticks.at(-1)!.toLocaleString()}). An earlier baseline at T${baselinePoint.tick.toLocaleString()} (Gini ${fixed(baselinePoint.prestigeGini)}, ${baselinePoint.deferenceEdges.toLocaleString()} links) precedes a ${gapInfo.maxGapTicks.toLocaleString()}-tick legacy thinning gap; switch to FULL SPAN to include it.</p>`;
  } else if (hasEarlyVoid && historySpanMode === "full") {
    bannerText = `<p class="ranking-quiet">Showing all ${allPoints.length} snapshots including the T${allPoints[0]!.tick.toLocaleString()} baseline. Dotted segments mark a ${gapInfo.maxGapTicks.toLocaleString()}-tick legacy thinning gap before minimum-gap thinning was enabled.</p>`;
  } else if (allPoints[0]!.kind === "baseline") {
    bannerText = `<p class="ranking-quiet">The first point is a baseline taken when tracking began at T${allPoints[0]!.tick.toLocaleString()}. It includes links that formed before that moment; nothing earlier is reconstructed.</p>`;
  }

  const hasArtifactGini = viewPoints.some((point) => point.artifactGini !== undefined);
  const hasNullTransitivity = viewPoints.some((point) => point.nullTransitivityP95 !== undefined);
  const hasReciprocity = viewPoints.some((point) => point.reciprocity !== undefined);

  const maxLinks = Math.max(1, ...viewPoints.map((point) => point.deferenceEdges));
  const maxGeneration = Math.max(1, ...viewPoints.map((point) => point.lineageMaxGeneration ?? 0));
  const transitivityLow = Math.min(-1, ...viewPoints.map((point) => point.transitivity ?? 0));
  const two = (value: number) => value.toFixed(2);
  const share = (value: number) => `${Math.round(value * 100)}%`;
  const whole = (value: number) => Math.round(value).toLocaleString();
  // Mirrors the chart grid in ranking.css: 3 + 2 columns, one column at 900px.
  const narrow = window.matchMedia("(max-width: 900px)").matches;
  const hostWidth = historyHost.clientWidth || 1200;
  const wide = Math.max(240, Math.floor((narrow ? hostWidth : hostWidth / 2) - 32));
  const regular = Math.max(240, Math.floor((narrow ? hostWidth : hostWidth / 3) - 32));

  const giniSeries: IChartSeries[] = [
    {
      label: "chance",
      className: "chance",
      values: viewPoints.map((point) => point.nullGiniP95),
      breakBeforeIndices: nullVersionBreaks,
    },
    ...(hasArtifactGini
      ? [
          {
            label: "artifacts",
            className: "ladder",
            values: viewPoints.map((point) => point.artifactGini),
          },
        ]
      : []),
    {
      label: "measured",
      className: "measured",
      values: viewPoints.map((point) => point.prestigeGini),
    },
  ];
  const giniLegend = [
    { label: "ALL MEASURED", className: "measured" },
    ...(hasArtifactGini ? [{ label: "ARTIFACT GINI", className: "ladder" }] : []),
    { label: "CHANCE 95TH PCT", className: "chance" },
  ];

  const transSeries: IChartSeries[] = [
    ...(hasNullTransitivity
      ? [
          {
            label: "chance",
            className: "chance",
            values: viewPoints.map((point) => point.nullTransitivityP95),
            breakBeforeIndices: nullVersionBreaks,
          },
        ]
      : []),
    ...(hasReciprocity
      ? [
          {
            label: "reciprocity",
            className: "links",
            values: viewPoints.map((point) => point.reciprocity),
          },
        ]
      : []),
    {
      label: "transitivity",
      className: "ladder",
      values: viewPoints.map((point) => point.transitivity),
    },
  ];
  const transLegend = [
    { label: "TRANSITIVITY", className: "ladder" },
    ...(hasNullTransitivity ? [{ label: "CHANCE 95TH PCT", className: "chance" }] : []),
    ...(hasReciprocity ? [{ label: "RECIPROCITY", className: "links" }] : []),
  ];

  historyHost.innerHTML = `${bannerText}<div class="ranking-charts">${[
    chartCard(
      "PRESTIGE GINI",
      "0 = equal · 1 = one bot holds all",
      chartSvg(
        wide,
        ticks,
        giniSeries,
        [0, 1],
        [],
        two,
        "Prestige Gini over time against the chance ceiling",
        viewGaps,
      ),
      giniLegend,
      true,
    ),
    chartCard(
      "TOP 10% SHARE",
      "share of earned prestige",
      chartSvg(
        wide,
        ticks,
        [
          {
            label: "chance",
            className: "chance",
            values: viewPoints.map((point) => point.nullTopDecileP95),
            breakBeforeIndices: nullVersionBreaks,
          },
          {
            label: "measured",
            className: "measured",
            values: viewPoints.map((point) => point.topDecileShare),
          },
        ],
        [0, 1],
        [{ value: 0.1, label: "EQUAL" }],
        share,
        "Top ten percent share of prestige over time against the chance ceiling",
        viewGaps,
      ),
      [
        { label: "MEASURED", className: "measured" },
        { label: "CHANCE 95TH PCT", className: "chance" },
      ],
      true,
    ),
    chartCard(
      hasReciprocity ? "TRANSITIVITY & RECIPROCITY" : "TRANSITIVITY",
      hasReciprocity ? "1 = ladder · recip = mutual" : "1 = ladder · 0 = random · <0 = cycles",
      chartSvg(
        regular,
        ticks,
        transSeries,
        [transitivityLow, 1],
        [{ value: 0, label: "RANDOM" }],
        two,
        "Triad transitivity over time",
        viewGaps,
      ),
      transLegend,
    ),
    chartCard(
      "LINEAGE DEPTH",
      "deepest fork generation alive",
      chartSvg(
        regular,
        ticks,
        [
          {
            label: "generation",
            className: "lineage",
            values: viewPoints.map((point) => point.lineageMaxGeneration),
          },
        ],
        [0, maxGeneration],
        [],
        whole,
        "Deepest artifact fork generation over time",
        viewGaps,
      ),
      [{ label: "MAX GENERATION", className: "lineage" }],
    ),
    chartCard(
      "DEFERENCE LINKS",
      "distinct bot-to-bot links",
      chartSvg(
        regular,
        ticks,
        [
          {
            label: "links",
            className: "links",
            values: viewPoints.map((point) => point.deferenceEdges),
          },
        ],
        [0, maxLinks],
        [],
        whole,
        "Deference links over time",
        viewGaps,
      ),
      [{ label: "LINKS", className: "links" }],
    ),
  ].join("")}</div><p class="ranking-quiet">${leaderRuns(allPoints)}</p>`;
}

interface IAgentView {
  agent: RankedAgent;
  prestige: number;
  rank?: number;
  weight: number;
}

function agentView(agent: RankedAgent, channel: ChannelFilter): IAgentView {
  if (channel === "artifacts" && agent.channelPrestige) {
    return {
      agent,
      prestige: agent.channelPrestige.artifacts,
      rank: agent.channelPrestige.artifactsRank,
      weight: agent.channelPrestige.artifactsWeight,
    };
  }
  if (channel === "skills" && agent.channelPrestige) {
    return {
      agent,
      prestige: agent.channelPrestige.skills,
      rank: agent.channelPrestige.skillsRank,
      weight: agent.channelPrestige.skillsWeight,
    };
  }
  return {
    agent,
    prestige: agent.prestige,
    rank: agent.rank,
    weight: agent.received.weight,
  };
}

function sortedViews(report: HierarchyReport, channel: ChannelFilter): IAgentView[] {
  const views = report.agents.map((agent) => agentView(agent, channel));
  if (channel === "all") return views;
  return views.sort(
    (first, second) =>
      second.prestige - first.prestige ||
      second.weight - first.weight ||
      first.agent.id.localeCompare(second.agent.id),
  );
}

function channelCardMarkup(
  title: string,
  subtitle: string,
  channelMetrics: IHierarchyChannelMetrics,
  selected: boolean,
): string {
  const nullModel = channelMetrics.nullModel;
  const badge = !nullModel
    ? `<span class="ranking-channel-badge">INSUFFICIENT DATA</span>`
    : nullModel.exceedsChance
      ? `<span class="ranking-channel-badge signal">BEYOND CHANCE</span>`
      : `<span class="ranking-channel-badge">WITHIN CHANCE</span>`;
  const giniPart = nullModel
    ? `GINI <b>${fixed(channelMetrics.prestigeGini)}</b> (≤ ${nullModel.giniP95.toFixed(2)} · p = ${nullModel.giniPValue.toFixed(2)})`
    : `GINI <b>${fixed(channelMetrics.prestigeGini)}</b>`;
  const transPart =
    channelMetrics.transitivity !== undefined
      ? `TRANS <b>${fixed(channelMetrics.transitivity)}</b>${nullModel?.transitivityP95 !== undefined ? ` (≤ ${nullModel.transitivityP95.toFixed(2)})` : ""}`
      : `TRANS <b>—</b>`;
  const recipPart = `RECIP <b>${percent(channelMetrics.reciprocity)}</b>`;
  const topList = channelMetrics.leaders.length
    ? channelMetrics.leaders
        .map((leader) => `${escapeHtml(leader.id)} ${leader.prestige.toFixed(2)}`)
        .join(" · ")
    : "no ranked leaders yet";
  return `<button type="button" class="ranking-channel-card${selected ? " active" : ""}" data-channel-card="${channelMetrics.channel}" aria-pressed="${String(selected)}">
    <span class="ranking-channel-head"><strong>${title}</strong>${badge}</span>
    <span class="ranking-channel-stats"><span>${giniPart}</span><span>${transPart}</span><span>${recipPart}</span></span>
    <span class="ranking-channel-sub">${percent(channelMetrics.weightShare)} OF WEIGHT (${channelMetrics.weight.toLocaleString()} WT · ${channelMetrics.edges.toLocaleString()} LINKS) · ${subtitle} · TOP: ${topList}</span>
  </button>`;
}

function renderChannels(report: HierarchyReport): void {
  const channels = report.metrics.channels;
  if (!channels) {
    channelsHost.innerHTML = "";
    return;
  }
  const { artifacts, skills } = channels;
  channelsHost.innerHTML = [
    channelCardMarkup(
      "PHYSICAL ARTIFACTS",
      "USED · MEASURED · REPAIRED · FORKED · LINEAGE",
      artifacts,
      activeChannel === "artifacts",
    ),
    channelCardMarkup(
      "LEARNED SKILLS",
      "GLOBAL CATALOG CRAFTING",
      skills,
      activeChannel === "skills",
    ),
  ].join("");
}

function distributionSvg(views: readonly IAgentView[]): string {
  const width = Math.max(240, (distribution.clientWidth || 1200) - 36);
  const height = 96;
  const values = views.map((entry) => entry.prestige);
  const max = Math.max(1, ...values);
  const slot = width / Math.max(1, values.length);
  const y = (value: number) => height - 14 - (value / max) * (height - 22);
  const bars = views
    .map((entry, position) => {
      const top = y(entry.prestige);
      return `<rect class="${entry.rank === undefined ? "floor" : "ranked"}" x="${(position * slot + 0.5).toFixed(1)}" y="${top.toFixed(1)}" width="${Math.max(1, slot - 1).toFixed(1)}" height="${(height - 14 - top).toFixed(1)}"/>`;
    })
    .join("");
  return `<svg viewBox="0 0 ${width} ${height}" role="img" aria-label="Prestige of every bot, highest first">${bars}<line class="reference" x1="0" x2="${width}" y1="${y(1).toFixed(1)}" y2="${y(1).toFixed(1)}"/><text class="reference-label" x="${width - 2}" y="${(y(1) - 4).toFixed(1)}" text-anchor="end">EQUAL SHARE 1.00</text><text class="axis" x="0" y="${height - 2}">HIGHEST</text><text class="axis" x="${width}" y="${height - 2}" text-anchor="end">LOWEST · ALL ${values.length} BOTS</text></svg>`;
}

function whyMarkup(agent: RankedAgent, channel: ChannelFilter): string {
  const relations = (Object.keys(relationLabels) as DeferenceRelation[]).filter((relation) => {
    if (agent.received[relation] <= 0) return false;
    if (channel === "artifacts") return ARTIFACT_RELATIONS.has(relation);
    if (channel === "skills") return relation === "learn";
    return true;
  });
  const chips = relations
    .map(
      (relation) =>
        `<span class="chip ${relation}">${relationLabels[relation]} ${agent.received[relation]}</span>`,
    )
    .join("");
  if (!chips) {
    return `<span class="ranking-quiet">${channel === "all" ? "no incoming links" : `no ${channel} links`}</span>`;
  }
  if (channel !== "all") return `<div class="chips">${chips}</div>`;
  const from = agent.topDeferrers
    .map((entry) => `${escapeHtml(entry.id)} ${entry.weight}`)
    .join(" · ");
  return `<div class="chips">${chips}</div><small>MOST FROM ${from}</small>`;
}

function madeMarkup(agent: RankedAgent): string {
  const { artifacts, skills, skillUses } = agent.authored;
  const fossilArtifacts = agent.authored.fossilArtifacts ?? 0;
  const fossilSkills = agent.authored.fossilSkills ?? 0;
  const artArchived = fossilArtifacts > 0 ? ` <small>+${fossilArtifacts} ARCHIVED</small>` : "";
  const skillArchived = fossilSkills > 0 ? ` <small>+${fossilSkills} ARCHIVED</small>` : "";
  return `${artifacts}${artArchived} <small>ARTIFACTS</small><br>${skills}${skillArchived} <small>SKILLS · ${skillUses} USES</small>`;
}

function rowMarkup(
  view: IAgentView,
  report: HierarchyReport,
  maxPrestige: number,
  channel: ChannelFilter,
): string {
  const { agent, prestige, rank, weight } = view;
  const width = Math.max(2, Math.round((prestige / maxPrestige) * 100));
  const deferrersCell =
    channel === "all"
      ? `<strong>${agent.received.deferrers}</strong> <small>BOTS · WEIGHT ${weight}</small>`
      : `<strong>${weight}</strong> <small>${channel.toUpperCase()} WEIGHT</small>`;
  const encodedId = encodeURIComponent(agent.id);
  return `<tr class="${rank === undefined ? "unranked" : ""}">
    <td class="rank">${rank === undefined ? "—" : `#${rank}`}</td>
    <td><div class="bot"><span class="portrait">${botPortraitSvg(`${report.seed}:${agent.id}`, false)}</span><span><strong>${escapeHtml(agent.name)}${rank === 1 ? `<em class="king"><i class="hn hn-crown-solid" aria-hidden="true"></i>KING</em>` : ""}</strong><small>${escapeHtml(agent.id)} <span class="bot-jump-links"><a href="/?bot=${encodedId}" title="Locate ${escapeHtml(agent.name)} on orbital map">MAP</a> · <a href="/?possess=${encodedId}" title="Possess ${escapeHtml(agent.name)} in 3D visor">POSSESS</a></span></small></span></div></td>
    <td><div class="prestige"><strong>${prestige.toFixed(2)}</strong><span><i style="width: ${width}%"></i></span></div></td>
    <td>${deferrersCell}</td>
    <td class="why">${whyMarkup(agent, channel)}</td>
    <td>${agent.given.targets} <small>BOTS · WEIGHT ${agent.given.weight}</small></td>
    <td>${madeMarkup(agent)}</td>
    <td class="muted">${agent.speech.heardBy} <small>BOTS</small></td>
  </tr>`;
}

function renderTable(report: HierarchyReport): void {
  for (const button of channelControls.querySelectorAll<HTMLButtonElement>(
    "button[data-channel]",
  )) {
    button.setAttribute("aria-pressed", String(button.dataset.channel === activeChannel));
  }
  renderChannels(report);

  const { metrics } = report;
  const views = sortedViews(report, activeChannel);
  const channelMetrics = activeChannel === "all" ? undefined : metrics.channels?.[activeChannel];
  const floor = channelMetrics ? channelMetrics.prestigeFloor : metrics.prestigeFloor;
  const insufficientReason = channelMetrics
    ? channelMetrics.insufficient.concentration
    : metrics.insufficient.concentration;
  const insufficient = insufficientReason !== undefined;
  const ranked = views.filter((entry) => entry.rank !== undefined).length;
  const fossils =
    metrics.fossilArtifacts || metrics.fossilSkills
      ? ` · COUNTS ${metrics.fossilArtifacts} ERODED ARTIFACTS, ${metrics.fossilSkills} EXTINCT SKILLS`
      : "";
  const channelPrefix = activeChannel === "all" ? "" : `${activeChannel.toUpperCase()} · `;
  tableMeta.textContent =
    channelPrefix +
    (insufficient
      ? "NO RANKING YET · INSUFFICIENT DATA"
      : `${ranked} RANKED · ${views.length - ranked} AT THE FLOOR (${floor.toFixed(2)})`) +
    fossils;
  distribution.innerHTML = distributionSvg(views);
  const evidence = views.filter((entry) => entry.weight > 0);
  empty.hidden = !insufficient;
  if (insufficient) {
    empty.innerHTML = `<strong>INSUFFICIENT DATA</strong><p>${escapeHtml(insufficientReason)}. Ranking ${metrics.agents} bots on so little evidence would invent an order, so no bot gets a rank number yet.${evidence.length ? " The bots below have received deference so far." : " No bot has received deference yet."}</p>`;
  }
  const visible = insufficient ? evidence : views;
  const shown = showAllRows ? visible : visible.slice(0, COLLAPSED_ROWS);
  const maxPrestige = Math.max(1, ...views.map((entry) => entry.prestige));
  rows.innerHTML = shown
    .map((view) => rowMarkup(view, report, maxPrestige, activeChannel))
    .join("");
  rows.closest(".ranking-table-wrap")!.toggleAttribute("hidden", shown.length === 0);
  moreButton.hidden = visible.length <= COLLAPSED_ROWS;
  moreButton.textContent = showAllRows
    ? `SHOW TOP ${COLLAPSED_ROWS}`
    : `SHOW ALL ${visible.length} BOTS`;
}

function render(report: HierarchyReport, history: HierarchyHistory | undefined): void {
  latest = { report, history };
  renderState();
  tickLabel.textContent = `TICK ${report.tick.toLocaleString()}`;
  renderSummary(report);
  verdict.innerHTML = verdictMarkup(report);
  renderHistory(history, report);
  renderTable(report);
}

async function fetchHierarchy(): Promise<HierarchyApiResponse> {
  const controller = new AbortController();
  const timeout = window.setTimeout(() => controller.abort(), 8_000);
  try {
    const response = await fetch("/api/hierarchy", {
      headers: { Accept: "application/json" },
      signal: controller.signal,
    });
    if (!response.ok || !response.headers.get("content-type")?.includes("application/json"))
      throw new Error("API unavailable");
    return (await response.json()) as HierarchyApiResponse;
  } finally {
    window.clearTimeout(timeout);
  }
}

function stopFallback(): void {
  if (fallbackTimer) window.clearInterval(fallbackTimer);
  fallbackTimer = undefined;
  fallbackWorld = undefined;
}

function startFallback(): void {
  mode = "fallback";
  if (fallbackTimer) {
    renderState();
    return;
  }
  // Same seed and pace as the world view's fallback.
  fallbackWorld = createInitialWorld(260826081);
  advanceWorld(fallbackWorld, 360);
  render(computeHierarchy(fallbackWorld), undefined);
  fallbackTimer = window.setInterval(() => {
    if (!fallbackWorld) return;
    advanceWorld(fallbackWorld, 25);
    render(computeHierarchy(fallbackWorld), undefined);
  }, 2_000);
}

async function load(): Promise<void> {
  try {
    const data = await fetchHierarchy();
    stopFallback();
    mode = "authoritative";
    render(data.current, data.history);
  } catch {
    if (latest && mode !== "fallback" && mode !== "loading") {
      mode = "stale";
      renderState();
    } else startFallback();
  }
}

retryButton.addEventListener("click", () => {
  if (mode === "fallback") {
    stopFallback();
    mode = "loading";
    latest = undefined;
    renderState();
  }
  void load();
});

spanControls.addEventListener("click", (event) => {
  const button = (event.target as HTMLElement).closest<HTMLButtonElement>("button[data-span]");
  if (!button || !latest) return;
  const nextSpan = button.dataset.span as HistorySpanMode;
  if (nextSpan === historySpanMode) return;
  historySpanMode = nextSpan;
  renderHistory(latest.history, latest.report);
});

channelControls.addEventListener("click", (event) => {
  const button = (event.target as HTMLElement).closest<HTMLButtonElement>("button[data-channel]");
  if (!button || !latest) return;
  const nextChannel = button.dataset.channel as ChannelFilter;
  if (nextChannel === activeChannel) return;
  activeChannel = nextChannel;
  renderTable(latest.report);
});

channelsHost.addEventListener("click", (event) => {
  const card = (event.target as HTMLElement).closest<HTMLButtonElement>(
    "button[data-channel-card]",
  );
  if (!card || !latest) return;
  const clicked = card.dataset.channelCard as DeferenceChannel;
  activeChannel = activeChannel === clicked ? "all" : clicked;
  renderTable(latest.report);
});

let resizeTimer: number | undefined;
window.addEventListener("resize", () => {
  window.clearTimeout(resizeTimer);
  resizeTimer = window.setTimeout(() => {
    if (!latest) return;
    renderHistory(latest.history, latest.report);
    distribution.innerHTML = distributionSvg(sortedViews(latest.report, activeChannel));
  }, 150);
});

moreButton.addEventListener("click", () => {
  showAllRows = !showAllRows;
  if (latest) renderTable(latest.report);
});

window.setInterval(() => {
  if (mode === "authoritative" || mode === "stale") void load();
}, 30_000);

renderState();
void load();
