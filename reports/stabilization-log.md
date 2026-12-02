# Stabilization log

## 2026-11-30 run 1 (investigation only, nothing shipped)

Release state: PR #13 (`4e302e8`) deployed as version `b4d8e69a`; rollback target `585e8742`. Its create path is not observed yet (text generation stays on cooldown until 00:00 UTC), so this run ships nothing.

**Promise tested:** the live feed line "mapped a rich water seam [new]" marks a real find.

**Evidence vs reality**

- Code: `gather()` in `src/sim/engine.ts` adds a `discovery` event on `rng.chance(0.035)` for any successful gather. It checks neither novelty nor richness beyond the 0.08 gather floor.
- Live snapshot at T3,437,595: 331,244 discoveries summed over 100 bots. 166 of 632 tidal tiles sit below 0.2 richness and still produce "rich" seam lines.
- Feed: 7 of the last 28 events are seam lines, all water, from bots refilling water.

**Conflict, patch held:** "discovery" feeds `agent.discoveries`, the world diary, and `facilitate_extension` in the NullClaw policy (`discoveries + artifactsTouched`). A novelty rule would change policy input, so the intended meaning needs a decision first.

**Falsifying case for a future fix:** a bot gathering the same depleted tidal tile 1,000 times should log zero "rich seam" events.

**Unchained verifications:** none run; this run read code and the live snapshot only.

**Technical vs user improvement:** no change shipped; PR #13 already restored decisions (100/100 scripts updated within 2,000 ticks after deploy, was min 88k ticks stale).

### Ticket ranking (RICE: reach x impact x confidence / effort; friction, regression risk and maintenance cost noted)

| #   | Ticket                                                                                                         | Reach        | Impact | Conf   | Effort | Score  | Regression risk         |
| --- | -------------------------------------------------------------------------------------------------------------- | ------------ | ------ | ------ | ------ | ------ | ----------------------- |
| 1   | Verify #13 create path after 00:00 UTC: creates commit, failures fall back, curiosity cooldown applies         | all bots     | high   | high   | low    | top    | none (read-only)        |
| 2   | Clef chooses `gather` for 97/100 bots when given the full menu; water stock target 3 keeps every bot refilling | all bots     | high   | medium | medium | high   | medium (economy tuning) |
| 3   | Discovery events fire on a dice roll, not novelty (this run)                                                   | every viewer | medium | high   | low    | high   | medium (policy input)   |
| 4   | Stat tiles show cumulative saturated metrics: MEAN PATH 777,149, REGIONS 100.0                                 | every viewer | low    | high   | low    | medium | low                     |
| 5   | Retryable text-generation errors (5xx, invalid response JSON) still hold world time for a retry                | all bots     | medium | medium | medium | medium | medium                  |
| 6   | Artifacts decay to zero health in about 1,400 ticks, so almost none get adopted                                | all bots     | medium | low    | high   | low    | high                    |

## 2026-11-29 23:33 UTC, run 2 (investigation only, nothing shipped)

Ticket 1 (#13 create path) is not observable yet: text generation stays on cooldown until 00:00 UTC. Decisions keep flowing: max script age 1,860 ticks, `lastError` empty, A039 still at 71 artifacts (no new copies).

**Promise tested:** once a bot holds its stock targets, it picks work other than gathering.

**Evidence vs reality (live snapshot T3,438,864)**

- 98/100 bots run goal `gather` with hold 4 (four 600-tick macroturns); 69 use `forage` = `[gather-local, seek-resource]`.
- All 98 hold every non-water material at its target of 6; 93/98 hold water at its target of 3; 98/98 can build.
- Result: `gather-local` fails ("precondition failed", 38 bots) or `seek-resource` walks toward water, the lowest fill ratio. A 40-minute no-op loop.
- Cause: `decisionObservation` shows inventory but not `materialStockTarget` (water 3, others 6), and `decisionRequest` offers `gather` even when every stock is full, so Clef sees gathering as useful.

**Candidate fix (held):** in `decisionRequest`, leave `gather` out of the goal menu when no emergency applies and every material meets its stock target. Constants: water target 3 (4 below 0.55 energy), other targets 6. Falsifying case: a bot with water 3.1 and 6.3 of each other material must not get `gather` in its menu; a bot with fungus 2 must.

**Why held:** it moves ~98 bots toward build, inspect, and maintain at once (artifact cap 140, capacity eviction), a broad economy shift. #13 is not observed through its create path yet; do not stack releases.

**Unchained verifications:** none; read-only snapshot analysis.

### Ranking update

1. Observe #13 create path after 00:00 UTC (unchanged, top).
2. Gather no-op loop (this run): confidence raised to high; effort low; regression risk medium-high. Ship only after #1 is observed, behind a replay of the decision request.
3. Discovery events on a dice roll (run 1, held).
4. Cumulative stat tiles (MEAN PATH 777,746, REGIONS 100).
5. Retryable text errors hold world time.
6. Artifact decay too fast for adoption.

## 2026-11-30 00:33 UTC, run 3 (verification only, nothing shipped)

**Promise tested:** #13 keeps bot decisions working across the 00:00 UTC quota reset, when create and build need text again.

**Evidence (live snapshot T3,442,368, health at the same time)**

- No decision discarded: max script age 2,399 ticks, `lastError` empty, no "kept …" events.
- Create fallback works: A086 spent a creative attempt 997 ticks ago and still has curiosity 1.0, so a create without text became explore and the cooldown applied.
- Crafts complete: A022 crafted Fungal Moisture-Signaling Patch at T3,442,220; 6 bots reset curiosity.
- Harness² rounds resumed in the open window: 39 → 41.
- Build guard holds: artifacts fell 71 → 56, all A039, no new copies.

**Technical verification vs user improvement:** #13 is verified technically. The visible gain is small: text generation hit a daily-scope block about 33 minutes after the reset (111 calls today), and `generationBlockedUntil` is now 2026-12-01 00:00 UTC. Builds, creates and the world diary get no text for about 23.5 hours a day; the diary stays at 8 entries with "Text generation provider is on cooldown".

**Conflict recorded, no patch:** whether the block is a 402 (credits) or a daily 429 is unknown; the worker stores only the cooldown, not the status. The remedy is an owner decision (credits, model, or call budget), outside this loop's no-settings scope.

**Ticket 2 (gather no-op) stays held:** with text blocked, removing `gather` would push ~98 bots into spec-less builds (up to one standing copy per station each, 6 stations, cap 140), causing capacity-eviction churn.

### Ranking update

1. Text-model daily block within ~33 min of reset (owner decision; record status code next time it trips). New, top.
2. Gather no-op loop (held; revisit once text is available most of the day).
3. Discovery events on a dice roll (held).
4. Cumulative stat tiles (MEAN PATH, REGIONS).
5. Retryable text errors hold world time.
6. Artifact decay too fast for adoption.
   Closed: observe #13 create path (verified this run).

## 2026-11-30 ~01:33 UTC, run 4 (investigation only, nothing shipped)

**Promise tested:** the stat tiles MEAN PATH and REGIONS tell a viewer something about the world now.

**Trace:** `recordTrail` (`src/sim/engine.ts:774`) adds each step to `agent.trajectory.pathLength` and each new 10×10 cell to `regionsVisited`; neither ever resets. `calculateMetrics` (`engine.ts:1743`) averages them over bots; `src/main.ts:787-788` prints them with one decimal. The bot card (`main.ts:746-747`) shows the same lifetime values per bot.

**Expected vs reality:** the tiles read as current activity; they are lifetime totals. MEAN PATH 777,749 and growing without bound; REGIONS 100.0 = every bot has seen every cell of a 100-cell grid, so the tile can never move again. Values are correct for their definition.

**Conflict recorded, patch held:** these look like research measures from the SwarmWorld-style metric set (mean path length, regions visited). Changing them to windowed values alters the metrics contract (`WorldMetrics`, public snapshot); relabeling as LIFETIME is a cosmetic gain. The owner decides whether they should be windowed (e.g. last 3,600 ticks) or relabeled.

**Falsifying case for a future fix:** if windowed, a bot that stands still for the whole window must add 0 path and 1 region.

**Plan for ticket 1 (text-model block cause):** the provider message appears only in the `lastError` written by the first batch after the block trips, between 00:00 and ~00:33 UTC; later batches overwrite it with "text generation on cooldown". The run that fires around 23:33 UTC should start one background poll of `/api/health` every 15 s from 23:59 to 00:45 UTC, keep every distinct `lastError`, then stop. No code change needed.

**Unchained verifications:** none; code read only.

### Ranking (unchanged order)

1. Text-model daily block within ~33 min of reset (capture status at next reset, then owner decision).
2. Gather no-op loop (held).
3. Discovery events on a dice roll (held).
4. Lifetime stat tiles (this run; held for owner intent).
5. Retryable text errors hold world time.
6. Artifact decay too fast for adoption.

## 2026-11-30 02:33 UTC, run 5 (investigation only, nothing shipped)

**Promise tested:** world time advances about 1 tick per second even when the text provider fails (ticket 5: retryable text errors make `maybeAskModel` return false, so `alarm()` skips the advance).

**Evidence (tick vs `lastAdvancedAt` and wall clock across this session's snapshots):**

| Window (UTC)                                  | Ticks | Seconds | Rate    |
| --------------------------------------------- | ----- | ------- | ------- |
| 22:38–23:12 (includes the #13 deploy restart) | 1,910 | 2,038   | 0.937/s |
| 23:12–23:33                                   | 1,269 | 1,272   | 0.998/s |
| 23:33–00:33 (text open after the reset)       | 3,504 | 3,597   | 0.974/s |
| 00:33–02:33                                   | 7,083 | 7,202   | 0.983/s |

**Expected vs reality:** the window with live text calls lost about 93 s in an hour, close to the steady-state overhead (1.7% at 00:33–02:33). No retry freeze appears. The code path still exists, but with text blocked about 23.5 h a day its reach stays small.

**Decision:** no patch; ticket 5 moves down. Re-measure after the next 00:00 UTC reset alongside the ticket 1 capture.

**Health:** `lastError` empty, 400 calls today, #13 still behaving.

**Unchained verifications:** none; arithmetic on recorded snapshots.

### Ranking

1. Text-model daily block within ~33 min of reset (capture at next reset).
2. Gather no-op loop (held).
3. Discovery events on a dice roll (held).
4. Lifetime stat tiles (held for owner intent).
5. Artifact decay too fast for adoption.
6. Retryable text errors hold world time (measured: no visible freeze; re-check at reset).

## 2026-11-30 03:33 UTC, run 6 (investigation only, nothing shipped)

**Promise tested:** a built artifact lasts long enough for other bots to find and adopt it.

**Trace:** `advanceArtifacts` (`src/sim/engine.ts`) cuts health by `0.0007 + contamination × 0.0009` every tick; service stops below 0.05. A perfect artifact on clean ground serves for at most ~1,357 ticks and reaches zero at 1,429 ticks. Live check: A039's copies went 1.00 → 0.56 in 626 ticks and hit 0.00 within ~1,400.

**History:** the rate dates from launch (`126f900`, 2026-08-29), when ticks were already 1 s (`ALARM_INTERVAL_MS` "1000"), so wall-clock lifetime (~24 min) never changed. What changed: `8ee4a22` (2026-10-20) moved the macroturn to 600 ticks (10 min). Measured in bot decisions, an artifact went from many macroturns of life to ~2.4. Bots mostly hold 4 macroturns, so a holding bot can miss an entire artifact lifetime nearby.

**Expected vs reality:** adoption runs at 3%; 2 of 65 artifacts had any adopter at session start; the ranking page shows 0 artifacts made for the top 11 bots.

**Conflict recorded, patch held:** the candidate fix is one constant (0.0007 → 0.00007, ~4 h life, ~24 macroturns), but it rebalances the economy: more standing artifacts against the 140 cap, longer-held build-guard slots, more service flux, shifted Gini/ranking inputs. The intended artifact lifespan relative to the 10-min macroturn is an owner decision.

**Falsifying case for a future fix:** with the new rate, an untouched artifact on clean ground must still serve (health > 0.05) at 6 macroturns (3,600 ticks) and must reach zero before the 21,600-tick erosion window ends.

**Possible shared cause (unconfirmed, one occurrence):** a constant set against the old decision cadence did not move with the 600-tick macroturn. Other tick-denominated windows exist (erosion 21,600, forgetting 43,200, diary 3,600); none is shown to be wrong yet. Record a design todo only if a second constant proves mis-scaled.

**Unchained verifications:** none; code, git history, and earlier snapshots only.

### Ranking

1. Text-model daily block within ~33 min of reset (capture at next reset).
2. Gather no-op loop (held).
3. Artifact life ~2.4 macroturns (this run; held for owner intent; design todo opened).
4. Discovery events on a dice roll (held).
5. Lifetime stat tiles (held for owner intent).
6. Retryable text errors hold world time (measured: no visible freeze).

## 2026-11-30 04:33 UTC, run 7 (investigation only, nothing shipped)

**Promise tested:** the Craft Tree lists each skill once, under its real recipe. Trigger: the owner's screenshot shows "Fungal Tidal Resonance" under WATER + CELLULOSE and "Tidal Fungal Resonance" under WATER + FUNGUS.

**Evidence (live `actionLibrary`, 17 recipe skills):**

- The screenshot pair is two different skills: `a-1w3up5d` "Tidal Fungal Resonance" (A036, water + fungus) and `a-1ma1lef` "Fungal Tidal Resonance" (A053, cellulose + water). Each sits under its true recipe. No rendering bug.
- One true name collision: `a-33gmqi` (A011) and `a-1n2yteq` (A022), both "Fungal Tidal Aquifer", both fungus + water, with different programs.
- `registerAction` (`src/sim/action-sandbox.ts`) dedups on program signature, not name, so the second registration is a distinct behavior by design. Clef sees each by id plus algorithm.

**Expected vs reality:** promise holds. The only gap is cosmetic: two identical display names under one pairing on the Craft Tree.

**Decision:** no patch. Renaming or rejecting same-name skills would change the novelty rule (behavior, not name), a design call. Logged as a low-friction UX note.

**Health (T3,456,516):** max script age 2,397, `lastError` empty, 697 calls today. Goals: gather 97, explore 3, build 0.

**New finding, artifact count falling:** 71 (T3,435,685) → 56 (T3,442,368) → 11 (T3,456,516). Before #13, A039 was frozen in a build script and supplied every artifact. Now it re-decides like the rest and the build guard blocks its unadopted copies, while no bot chooses `build`. With artifacts living ~24 min (ticket 3), the world is heading to zero artifacts. #13 fixed real bugs, but this side effect makes tickets 2 and 3 more urgent; both still need an owner call before any patch.

**Unchained verifications:** none; live snapshot and code read only.

### Ranking

1. Gather no-op loop: no bot builds, artifacts 71 → 11 since #13 (raised; owner call on menu change).
2. Artifact life ~2.4 macroturns (raised with 1; owner call on lifespan).
3. Text-model daily block within ~33 min of reset (capture at next reset).
4. Discovery events on a dice roll (held).
5. Lifetime stat tiles (held for owner intent).
6. Retryable text errors hold world time (measured: no visible freeze).
7. Same-name skills under one recipe pairing on the Craft Tree (cosmetic, new).

## 2026-11-30 05:33 UTC, run 8 (shipped PR #14)

**Promise tested:** bots with full stocks pick productive work, and the world keeps building artifacts.

**Evidence before:** live artifacts 0 (71 → 56 → 11 → 0 since #13); total builds stuck at 8,979 for 5 hours; 100/100 bots build-ready; goals gather 98, explore 2, build 0. A039 left its frozen build script after #13 and its goal became gather, so `seek-resource` walks to resources and `build-local` never reaches a station. The build guard is not the blocker: A039's copies had already decayed.

**Intent:** explicit in the bot prompt ("once water inventory reaches 3, choose … build, inspect, maintain, explore, craft, or create") and in `gather()`, which refuses at the stock target. The Clef menu offering gather contradicted both. The owner does not answer questions, so holding for an owner call would hold forever.

**Change:** `decisionRequest` drops gather from the goal menu when no emergency applies and every stock meets `stockTarget` (now exported from the engine; water 3, or 4 below 0.55 energy; others 6), with a half-rounding-step margin because the observation rounds inventory to 0.1 and energy to 0.01. Emergency menu unchanged.

**Falsifying case:** water 3.1 + 6.3 of each other material at energy 0.72 must not see gather (failed on old code, passes now); fungus 2, fungus 6.0 (rounded), or energy 0.55 with water 3.2 must see gather; emergency stays gather-only.

**Checks:** consumers checked: harness `require gather` guard fires only below 1.5 water and guards skip absent labels; single-option menus resolve locally. fx review reproduced the rounding edge; fixed. Full suite 348 pass, vp check, tsc, build, CI green (3 checks). Deployed `1d347c89`; rollback target `b4d8e69a`; smoke: root 200, health ok.

**Observed after deploy (live, 1-min samples):** new code active ~05:49 UTC. Goals moved from gather 98 / explore 2 to gather 71 / craft 18 / explore 11 by 05:59; first build at ~06:00 (total builds 8,979 → 8,980, artifacts 0 → 1). Gather drifts back to the mid-70s as crafts spend ingredients below target, which is the intended reason to gather. No errors; ticks ~1/s.

**Technical vs user improvement:** technically verified. Visible gain so far: bots craft and explore again and the artifact count left zero. Whether builds recover to a steady artifact population is not yet shown; artifact life is still ~24 min (ticket 3).

### Ranking

1. Artifact life ~2.4 macroturns (owner intent; now the main limit on artifact count).
2. Text-model daily block within ~33 min of reset (capture at next reset).
3. Discovery events on a dice roll (held).
4. Lifetime stat tiles (held for owner intent).
5. Retryable text errors hold world time (measured: no visible freeze).
6. Same-name skills on the Craft Tree (cosmetic).
   Closed: gather no-op loop (#14).

## 2026-11-30 06:33 UTC, run 9 (observation only, nothing shipped)

**Promise tested:** after #14 the world keeps building and holds a steady artifact population.

**Evidence (live T3,463,560, one hour after #14 took effect):** goals gather 79, explore 12, craft 8, build 1; max script age 2,394; `lastError` empty; 1,089 calls today. Builds 8,979 → 8,983 in the hour, all by A014, all spec-less generic names (text blocked); artifacts 4 (health 0, 0, 0.06, 0.85), 0 adopted, 0 used. 31 gather bots report `gather-local precondition failed` while `seek-resource` moves them toward their short material; that is travel, not the old no-op.

**Expected vs reality:** #14 holds technically (no errors, decisions diverse) but the artifact population stays near zero: a trickle of builds against a ~24-minute working life.

**Ticket 1 intent check:** README promises artifacts "remain in the world while agents use them" and erode after 21,600 untouched ticks once dead (`README.md:29, 82`). That holds. No document states how long an artifact should keep working; the decay rate stays an owner design call. Patch held.

**Release state:** #14 observed for one hour with no regression; nothing stacked on it.

**Unchained verifications:** none; live snapshot and docs only.

### Ranking (unchanged)

1. Artifact working life ~24 min (held; no stated intent).
2. Text-model daily block within ~33 min of reset (capture at next reset).
3. Discovery events on a dice roll (held).
4. Lifetime stat tiles (held).
5. Retryable text errors hold world time.
6. Same-name skills on the Craft Tree (cosmetic).

## 2026-11-30 07:33 UTC, run 10 (shipped diary age label)

**Promise tested:** the World Diary panel describes what is happening now.

**Evidence:** `/api/world-diary` holds 8 entries; the newest (id 8) was written 2026-11-10 and covers T1,323,045–T1,857,045, while the world is at T3,467,044 (~18 days of ticks later). `nextWorldDiaryTick` keeps moving because every attempt defers with "Text generation provider is on cooldown". The panel (`diaryMarkup`, `src/main.ts`) showed only the tick range, so a viewer had no cue that the summary is weeks old.

**Change:** the header now appends the existing `formatTickAge` label of `entry.endTick` (e.g. "T1,323,045–T1,857,045 · 18d old"), the same age labels the Craft Tree already uses. `.diary-entry > div` gets `flex-wrap: wrap` so a longer label wraps instead of overflowing. No new constants.

**Controlled reproduction before editing:** headless system Chrome on the live site, proposed text injected into the live header. Desktop (1512 px): row 332 px, label 96 + header 223 + gap 10 = 329 px, no overflow (3 px spare, so the wrap guard matters for 3-digit day counts). Mobile (400 px): the diary panel is not shown, so no layout risk.

**Falsifying case:** after deploy the live header must carry an age label and the row must have `scrollWidth <= clientWidth`.

**Root cause not fixed (held):** the diary never gets a slot because the text model blocks ~33 min after each UTC reset. It belongs with ticket 2 (text-model block).

**Technical vs user improvement:** the panel now shows its age, so the screen matches reality; the diary content itself is still stale.

## 2026-11-30 08:33 UTC, run 11 (investigation only, nothing shipped)

**Release check:** #16 (diary age label) verified live last run; health clean at T3,470,545: `lastError` empty, 1,618 calls today, 10 artifacts (up from 4), 1,113 completed crafts.

**Promise tested:** the World Diary gets a chance to write when text generation reopens after 00:00 UTC.

**Trace:** `maybeWriteWorldDiary` (`worker/index.ts:1501`) defers by one macroturn (600 ticks) on cooldown, cap, or failure (`deferWorldDiary`, line 1605). The ~33-min open window gives about three attempts a night. A failed attempt stores its message in `last_error`, but the next cooldown deferral overwrites it within 10 min, so the reason for 20 nights of failures is unrecorded. The midnight capture plan (run 4) should log `worldDiaryLastError` alongside `lastError`.

**New finding, unbounded diary event table:** `appendDiaryEvent` inserts every feed event into `world_diary_events`; rows are deleted only after a successful diary write (line 1594). None has succeeded since T1,857,045, so ~1.6M ticks of events remain, and each 10-min attempt runs `COUNT … GROUP BY` and `SELECT … LIMIT 80` over the whole range. Preliminary size: discoveries alone ~0.095/tick (2,637 over 27,875 ticks) → ~152k rows, ~18 MB; with decision and pre-#13 failure events plausibly 150k–650k rows (18–80 MB). Growth ~8k–35k rows/day. Unmeasured: the actual row count (no endpoint exposes it).

**Decision:** no patch. Capping rows would change the diary's interval event counts (a design call), and the size is far from Durable Object limits. A diary success clears the table, so fixing the text-model block (ticket 1 below) would also fix this.

**Unchained verifications:** none; code read plus counter arithmetic.

### Ranking

1. Text-model daily block (~33 min after reset): blocks decisions' text, the diary, and indirectly the diary table cleanup. Capture `lastError` + `worldDiaryLastError` at the next reset.
2. Artifact working life ~24 min (held; no stated intent).
3. Unbounded `world_diary_events` growth (new; cleared by any diary success).
4. Discovery events on a dice roll (held).
5. Lifetime stat tiles (held).
6. Retryable text errors hold world time (no visible freeze).
7. Same-name skills on the Craft Tree (cosmetic).

## 2026-11-30, owner said "auto-deploy" / "auto-commit" (shipped artifact working life)

The owner's instruction removes the owner-call gate on held fixes; verified fixes now ship. First: ticket 2, artifact working life.

**Change:** `advanceArtifacts` wear `0.0007 + contamination × 0.0009` per tick → `0.00007 + contamination × 0.00009`. A clean artifact now works ~14,300 ticks (~4 h, ~24 macroturns) instead of ~1,429 (~24 min, ~2.4 macroturns). Erosion window (21,600 untouched ticks after death) and service cutoff (0.05) unchanged, so a dead artifact still erodes within ~10 h of its last touch.

**Falsifying case (new test):** an untouched `signal` artifact on clean ground keeps health > 0.05 after 3,600 ticks and reaches 0 within 21,600. Fails on the old rate (0 at 3,600), passes now.

**Expected effects:** more standing artifacts (cap 140 unchanged; builds run ~4/h now), the build guard holds each bot's unadopted-copy slot longer, more service flux, ranking inputs shift as artifacts get more contact. Rollback: previous version.

## 2026-11-30 run 12 (observation only, nothing shipped)

**Promise tested:** with artifacts working for hours (#17), bots meet and use each other's artifacts.

**Evidence (live T3,474,043, under an hour after #17):** 22 artifacts from 4 builders (A055 7, A014 6, A003 5, A074 4), against a single builder before; 15 are forks (generation > 1); 17 have delivered service; 10 still work (12 dead ones predate #17). 0 recorded uses or adopters: only 2 bots chose `inspect`, and forking does not count as a use. Goals: gather 73, explore 17, craft 7, inspect 2, build 1. `lastError` empty; max script age 2,365.

**Expected vs reality:** lineage and multi-builder activity are back; direct use and adoption are not there yet. Re-measure after a full hour; a fork-heavy, use-free pattern would point at how inspect is offered, not at wear.

**New finding (pre-existing, low):** A016 rebooted at T3,474,043 holding a craft commitment with 0 water. `decisionRequest` hides the emergency water refill whenever a commitment exists (`emergencyWater = !commitment && lowReserve`), so a committed crafter can drain water, reboot, and get forced back into the same craft. Predates #14 and #17. Scale now: 1 bot below 0.3 energy, 3 below 1 water.

**Unchained verifications:** none; live snapshot only.

### Ranking

1. Text-model daily block (owner: credits or model; capture at next reset).
2. Watch #17: use and adoption still 0 (re-measure next run).
3. Unbounded `world_diary_events` growth (cleared by any diary success).
4. Discovery events on a dice roll.
5. Lifetime stat tiles.
6. Committed crafters cannot refill water (new, 1 bot).
7. Retryable text errors hold world time (no visible freeze).
8. Same-name skills on the Craft Tree (cosmetic).

## 2026-11-30 ranking review (owner request)

Full analysis: `reports/ranking-analysis-2026-11-30.md`. Live page matches `/api/hierarchy` (788 links, Gini 0.80, top 10% 63%, transitivity 0.91, King A011). New ticket: the "beyond chance" null model shuffles links across all bots, but 95% of links are `learn` and can only target skill authors; a per-act-type null would test concentration fairly (methodology change, held).

## 2026-11-30 run 13 (investigation only, nothing shipped)

**Promise tested:** with artifacts lasting hours (#17, live over an hour), bots inspect, use, and adopt each other's artifacts.

**Evidence (live T3,477,525):** 53 artifacts, 40 working, 8 builders, 46 forks; but 0 uses, 0 adopters, 0 service inspections. Goals: gather 63, explore 25, craft 7, build 5, inspect 0, maintain 0. No bot runs `inspect-local`, `repair-local`, or `seek-artifact`. `lastError` empty; max script age 2,369.

**Cause:** `decisionObservation` lists artifacts within 6 tiles only (`distanceSquared <= 36`). Artifacts exist only at the 6 stations, and only 6 of 100 bots (3 builders, 2 gatherers, 1 explorer) can see one. For the other 94, Clef sees an empty `visibleArtifacts`, so `inspect` and `maintain` look pointless, even though the `study` program (`inspect-local → seek-artifact → roam`) would walk to the nearest artifact at any distance. Forks happen because builders stand at stations next to other bots' artifacts.

**Conflict recorded, patch held:** the fix would widen perception (e.g., add the nearest artifact's distance to the observation), but README states the design rule that agents "receive local observations" (`README.md:9`) and that artifacts are "physically encountered" (line 29). Widening perception would change the core stigmergy premise, so it is an owner design call even under auto-deploy.

**Falsifying case for a future fix:** with the change, a bot 20 tiles from every artifact must see at least one artifact reference, and over one hour at least one non-builder must record an `inspect` use; bots within 6 tiles must see exactly what they see today.

**Unchained verifications:** none; live snapshot, code, and README only.

### Ranking

1. Text-model daily block (owner: credits or model; capture at next reset).
2. Bots can't inspect what they can't see: 94/100 see no artifact (new; held on the local-perception rule).
3. Ranking null model ignores who can receive each act type (methodology, held).
4. Unbounded `world_diary_events` growth (cleared by any diary success).
5. Discovery events on a dice roll.
6. Lifetime stat tiles.
7. Committed crafters cannot refill water (1 bot).
8. Retryable text errors hold world time (no visible freeze).
9. Same-name skills on the Craft Tree (cosmetic).
   Closed: watch #17 (verified: 53 artifacts, 8 builders, 46 forks).

## 2026-11-30 run 14 + #20 rollout (DeepSeek Flash text model, owner approved)

**Promise tested:** with a paid text model, bots invent skills again, artifacts carry real descriptions, and the diary writes.

**Rollout:** deployed `b3a805e7` ~11:29 UTC; the Durable Object switched at 11:34:32 (health `generationModel` = `~deepseek/deepseek-flash-latest`); the stale free-tier cooldown cleared on load. Rollback target `97941c1d`, unused.

**Evidence (live samples every 3 min for 15 min):**

- Text failures: 0; `generationBlockedUntil` cleared; `lastError` empty throughout.
- Spend (all models, incl. Clef): $0.0181 in 15.1 min ≈ **$1.73/day**, against the $1.50 estimate.
- Skills 24 → 33: 9 new skills with distinct recipes and programs, the first in ~6 days (e.g. Grit-Seam Tidal Catch, A063; Tidal Spore Seep Gauge, A081).
- 6 new artifacts, all with complete specifications (e.g. Chitin-Ribbed Dew Comb: "Catch condensation on ribbed surfaces and channel droplets into a basin").
- World Diary entry 9 written by deepseek/deepseek-v4.1-flash-1017, covering T1,857,045–3,481,245: the first since 11-10. Its success also cleared the `world_diary_events` backlog (ticket closed).
- Goals now include `inspect` (2) and `create` (1).

**Small finding, not fixed:** A063, A038, and A050 each built two copies of one artifact. The build guard holds one unadopted copy per station id; several stations share a kind, so a bot can hold one per station. Low impact now; watch for spam.

**Technical vs user improvement:** both. Technically, text calls succeed with 0 reasoning tokens. Visibly, the Craft Tree grows, artifacts carry real names and descriptions, and the diary is current.

### Ranking

1. Bots can't inspect what they can't see: 94/100 see no artifact (held on the local-perception rule).
2. Ranking null model ignores who can receive each act type (methodology, held).
3. Discovery events on a dice roll.
4. Lifetime stat tiles.
5. Same-artifact copies across stations of one kind (new, low).
6. Committed crafters cannot refill water (1 bot).
7. Retryable text errors hold world time (re-measure now that text runs all day).
8. Same-name skills on the Craft Tree (cosmetic).
   Closed: text-model daily block (#20); unbounded diary event table (cleared by the first diary success).

## 2026-11-30 run 15 (shipped: keep prestige when the full skill library evicts)

**Promise tested:** with text running all day (#20, live 59 min), the world stays healthy and within budget.

**Evidence (live, 59.2 min after the switch):** spend $0.108/h ≈ **$2.63/day** (above the $1.50 estimate, below the $8 ceiling; builds rose 1 → 10 goals); 0 text failures; tick rate **0.82/s**, down from ~0.98 (ticket 7 now visible: the alarm awaits inline text calls); skills 24 → 45 (+21); 113 artifacts, 43 new, 31 with specs; **11 artifacts used and adopted**, the first this session; A063 holds 7 artifacts named "Grit-Seam Tidal Catch".

**Bug found (imminent):** the library caps at 64 (`trimDynamicActions`); at +21/h it fills in about an hour. The trim splices the oldest dynamic skill with no fossil, while `computeHierarchy` builds `learn` links only from the live library and `fossils.skills`. Each eviction would erase the oldest authors' learn links (A011's 128 links and its #1 rank first), breaking the README promise "Pruning does not erase prestige" (`README.md:100`).

**Change:** `completeCrafting` snapshots the library before `registerAction`; `retireEvictedSkills` (pruning) treats each evicted skill like forgetting (knowers drop the id, `forgottenBy` records them) and fossilizes it with the existing `fossilizeSkill`. Eviction order (oldest first) and caps (64 library, 128 fossils) are unchanged.

**Falsifying case (new test):** a full library with a skill B learned from A; one more creative session evicts it; the fossil must carry B as knower and `collectDeferenceActs` must keep B → A `learn`. Fails on the old code (no fossil), passes now.

### Ranking

1. Tick rate 0.82/s since text runs all day (ticket 7 confirmed; alarm awaits text calls).
2. Spend $2.63/day vs $1.50 estimate (watch the 24-h total).
3. Bots can't see artifacts beyond 6 tiles (held on the local-perception rule).
4. A063 holds 7 same-name artifacts (check forks vs copies).
5. Ranking null model ignores who can receive each act type (held).
6. Discovery events on a dice roll; lifetime stat tiles; crafter water; same-name skills.

## 2026-11-30 #22 live verification (first library eviction)

**Evidence:** at 14:06 UTC the library reached 64 and evicted its oldest skill, `a-qttopx` "Tidal Mineral Resolver" (A098). Extinct skills 190 → 191; the fossil keeps all 11 knowers; A098 still receives 11 `learn` links from 11 bots (rank 35). Top ranks intact: A011 (learn 139, up from 128), A022 (83), A012 (71). Graph after: 1,170 links (from 788 this morning), Gini 0.70 (from 0.80), 81 bots ranked (from 60).

**Note (documented behavior):** the skill fossil archive is full (128). At ~21 new skills/h, each eviction now pushes the oldest fossil out, and README states those fossils' learn links drop out (`README.md:100`). Expect the archive to turn over within ~6 h; prestige from skills older than the archive window will fade by design.

**Watcher note:** the first watcher never fired (zsh does not word-split `$out`), and Python's default user agent got HTTP 403 from the site. Use a browser user agent for scripted reads.

**Ranking:** 1. tick rate 0.82/s since text runs all day; 2. spend $2.63/day vs $1.50 estimate (24-h check); 3. local-perception inspect gap (held); 4. A063 same-name copies; 5. null model (held); 6. minor tickets. Closed: skill-eviction prestige loss (#22, verified).

**Result (rolled back):** live rate after the switch: 0.971, 0.839, 0.963, 0.748 ticks/s over four 2-min windows (mean 0.88, unchanged). The watcher's < 0.8/s rule triggered `wrangler rollback` to `52c934b6` (the #22 build) at ~15:06 UTC. Most lost time sits in ticks whose model calls exceed the interval, which start-based spacing cannot recover. #24 is reverted on `main` so the next deploy does not re-ship it. Ticket stays open: the real lever is not awaiting text generation inside the tick, an architecture change.

## 2026-11-30 run 18 (shipped: keep used artifacts at capacity)

**Promise tested:** a bot does not pile up copies (the #13 build guard), and artifacts "remain in the world while agents use them" (`README.md:29`).

**Evidence (live T3,492,9xx, 140 artifacts = cap):** A001 and A051 each hold 20 same-name artifacts, all forks (generation 3–5, parents by other bots); no creator holds two standing unadopted gen-1 copies at one station, so the guard holds. But fossils show 164 capacity removals in the last 20,000 ticks, **83 of them used or adopted** (e.g. Trellis Exchange, A014, 99 uses; a Chitin-Bound Cellulose Dew Wick, A001, 99 uses, 4 adopters), while unused forks stayed.

**Cause:** `build()` retires the first artifact with health ≤ 0.08, else index 0 (the oldest). Since #17 slowed wear, few artifacts reach 0.08, so the oldest is removed regardless of use.

**Change:** retire a dead artifact first, then the oldest artifact with no uses and no adopters, then the oldest. Cap 140 and the 0.08 threshold unchanged.

**Falsifying case (new test):** a full world whose oldest artifact is used and one newer artifact unused; the next build removes the unused one and keeps the used one. Fails on the old code, passes now.

**Review fix:** Codex and Bugbot both flagged that the new artifact (appended before the search, always unused) was itself retired in a full world of used artifacts. The search now skips the just-built entry; the test covers that case and fails on the first commit.

**Live verification (#26, `d66d9026`):** over 15 min / 771 ticks after the switch, 8 capacity removals, **0 of them used or adopted** (before: 83 of 164 in 20,000 ticks). Standing: 140 = 20 used or adopted + 120 unused. Ticks 0.86/s, no errors; no rollback.

### Ranking

1. Slow clock ~0.86/s (design: stop awaiting text inside the tick).
2. Spend vs $1.50 estimate (24-h total due ~11:34 UTC Dec 1).
3. Fork volume: A001 and A051 each forked 20× in ~3,400 ticks; forks bypass the build guard by design and fill the cap with unused work.
4. Local-perception inspect gap (held); null model (held).
5. Minor: discovery dice roll, lifetime stat tiles, crafter water, same-name skills.
   Closed: used artifacts lost at capacity (#26, verified).

## 2026-11-30 run 19 (investigation only; #26 still inside its observation hour)

**Promise tested:** forks are inheritance (building on others' work), not a way to fill the world with unused copies.

**Evidence (live T3,495,877, last 3,600 ticks):** 47 builds, all forks (0 gen-1), from 12 bots; 2 of 47 used or adopted. A004 forked 15 times (program `gather-local, seek-resource, build-local`, hold 4), A051 11 times. Standing: 140 = cap, 120 unused. Each fork spends 5 material + 1.5 water and adds a weight-3 `fork` link to the parent author, so fork volume churns the capped pool and inflates prestige.

**Cause:** `build()` applies the #13 guard only when `!canFork`; a bot at a station next to another bot's artifact can fork every time its program reaches `build-local`.

**Candidate fix (held until #26 has a clean hour):** apply the same guard to forks: no new artifact at a station while the bot's own standing (health > 0.08) unadopted artifact from that station exists, fork or not.

**Falsifying case:** a bot standing next to another bot's artifact, holding one standing unadopted fork of its own at that station, must not fork again; once its fork gains an adopter, it may.

**Intent check:** README calls artifacts "physically encountered" and keeps "executable lineage"; nothing promises unlimited forks per bot. The guard's stated purpose ("an agent does not pile up fresh copies") covers this case.

## 2026-11-30 run 20 (shipped: build guard covers forks)

**Precondition:** #26 clean for over an hour: 75 capacity removals since deploy, 0 used or adopted; used/adopted standing 20 → 25; no errors.

**Change (planned in run 19):** `build()` drops `!canFork &&` from the guard, so a fork also fails while the bot's own standing unadopted artifact from that station exists. Health 0.08 unchanged.

**Falsifying case (new test):** a bot next to another bot's artifact forks once (generation 2); a second fork fails ("build-local precondition failed"); after its fork gains an adopter, it forks again. Fails on the old code (two forks), passes now. Suite 352 pass.

**Expected live effect:** fork rate drops from 47/hour (A004 15, A051 11) to at most one standing unadopted artifact per bot per station; unused share of the 140 cap should fall as churn slows.

**Deploy note:** the first #28 deploy failed silently: Wrangler's OAuth token had expired (non-interactive refresh failed). The owner ran `wrangler login`; deployed `3d082123` at 18:40 UTC.

**Live verification (#28):** 20 min / 1,025 ticks after the switch: 0 builds, 0 forks (before: 47 forks/hour); no bot+station with more than one new unadopted artifact; ticks 0.85/s, no errors; no rollback. Standing 140, 121 unused.

**Side effect to watch:** building has paused, not just slowed. Most building bots still hold standing unadopted forks from the spam phase, which now block them until adopted or worn out (~4 h at the #17 wear rate). Expect building to resume within ~4 h at ≤1 unadopted artifact per bot per station. If it has not resumed by ~23:00 UTC, the guard is too strict and should key on recent builds instead.

### Ranking

1. Check building resumes by ~23:00 UTC (#28 side effect).
2. Slow clock ~0.85/s (design).
3. Spend vs $1.50 estimate (24-h total ~11:34 UTC Dec 1).
4. Local-perception inspect gap (held); null model (held); minor tickets.
   Closed: fork spam (#28, verified).

## 2026-11-30 run 22 (observation only; #28 under an hour live)

**Promise tested:** building resumes under the fork guard.

**Evidence (T3,504,391, ~53 min after #28):** 1 build (a fork) since the switch; 20 bots hold standing unadopted artifacts that block 1–5 stations each; 4 bots chose `build`, 3 of them hit `build-local precondition failed`. The 121 unused standing artifacts sit at health 0.40–0.99 (median 0.62); at 0.00007 wear per tick they cross 0.08 in ~4,500 ticks (weakest) to ~7,700 ticks (median), about 1.5–2.5 h at 0.85 ticks/s. `lastError` empty.

**Read:** on track for the ~23:00 UTC check; no patch.

## 2026-11-30 run 23 (observation only)

**Promise tested:** building resumes under the fork guard (#28).

**Evidence (T3,507,306):** 8 builds since the switch, 7 in the last 3,000 ticks, from 6 bots (before #28, two bots made most forks). Unused standing artifacts: 125, health min 0.19 / median 0.43 (an hour ago 0.40 / 0.62). Bots blocked: 24 (up from 20, since each new build blocks its builder until adopted). 8 bots chose `build`, 6 hit the guard. `lastError` empty.

**Read:** building has resumed at a spread-out, low rate; the guard behaves as designed. Final check at ~23:00 UTC.

## 2026-11-30 run 24 (observation only: spend check)

**Promise tested:** DeepSeek text costs about $1.50/day (estimate given before the owner approved #20).

**Evidence (9.99 h since the 11:34 UTC switch):** total cost +$1.150 → **$2.76/day** for all models; the Clef-only baseline before the switch was $0.95/day (12.9 h), so DeepSeek adds **~$1.81/day** (+21% over the central estimate, well under the $8.10 ceiling). Calls ~12,100/day against the 21,600 cap; $0.228 per 1,000 calls. `lastError` empty.

**Other:** extinct skills 191 → 277 since the library filled (~12 evictions/h); the 128-fossil archive now rolls over, so the oldest skills' learn links leave the ranking as documented.

**Read:** spend is within the stated range; no patch. Full 24-h figure due ~11:34 UTC Dec 1.

## 2026-11-30 22:33 UTC, run 25 (observation only)

**Promise tested:** building resumes under the fork guard (#28 side effect; check due ~23:00 UTC).

**Evidence (T3,513,072):** 25 builds since the switch, 9 in the last 3,600 ticks, from 6 bots, at most 3 per bot (one per station); 140 standing, 22 used or adopted. 5 bot+station pairs hold more than one standing unadopted artifact, counting pre-guard leftovers. **Closed:** building resumed; the guard is not too strict.

**New occurrence:** `lastError` = "1/1 decisions failed · A024: OpenRouter returned invalid response JSON". That message is the retryable path (non-JSON response body), so `maybeAskModel` returns false and the tick waits for a retry. One occurrence; next run counts how often it appears before deciding whether ticket "retryable text errors hold world time" needs a fix.

### Ranking

1. Retryable text errors hold world time (first live occurrence on DeepSeek; measure frequency).
2. Slow clock ~0.85/s (design).
3. Full 24-h spend due ~11:34 UTC Dec 1 (so far $2.76/day total, DeepSeek ~$1.81).
4. Local-perception inspect gap (held); null model (held); minor tickets.

## 2026-11-30 23:33 UTC, run 26 (investigation only)

**Promise tested:** a retryable text error does not hold world time noticeably.

**Evidence (58 health samples, 5 s apart, 304 s):** 260 ticks = 0.854/s (normal); no 5-s sample without tick progress; "invalid response JSON" did not recur. **Ticket "retryable text errors hold world time": no measurable impact; moved to the bottom.**

**New finding:** 3 of 58 samples showed "OpenRouter directive failed local schema validation" (A024, A085, A047). That is the non-retryable path: since #13 the Clef choice commits, but the paid text (spec, creative session, note, speech) from that call is lost.

**Suspect (unproven):** `requestDirective` builds the result from `...decision.directive` (Clef's choices) plus only `note`, `speech`, `artifactSpecification`, and `creativeSession` from the model, yet it rejects the whole reply if any unused field fails: `goal`, `targetMaterial`, `controllerAction`, `actionId`/`craftActionId` types, or an `icon` outside `assignableActionIcons`.

**Next run (controlled reproduction):** send DeepSeek the exact request for a live agent observation with `agentDirectiveResponseFormat`, run the local validator on the replies, and record which field fails. Patch only if the failing fields are ones the worker discards; otherwise record the conflict.

## 2026-12-01 00:33 UTC, run 27 (controlled reproduction, nothing shipped)

**Promise tested:** a valid DeepSeek reply is not discarded by local validation.

**Controlled reproduction:** 20 real requests to `~deepseek/deepseek-flash-latest` with the worker's exact system prompts, strict `agent_directive` schema, `require_parameters`, reasoning off, and observations built from 20 random live bots (10 `build`, 10 `create` decisions). Python copies of the worker's checks (`isGoal`, `isMaterial`, `isAction`, string types, icon allow-list, `isArtifactSpecificationShape`, `isCreativeSessionShape`) ran on each reply.

**Result:** 20/20 passed. The live failures (3 of 58 health samples in run 26) did not reproduce. At 20 clean samples, the true failure rate is probably below ~15%; the cause may be provider routing behind the alias (not all providers enforce strict schemas equally) or a state not replayed (e.g. a pending `craftingTarget`).

**Decision:** patch held; evidence too weak to relax validation. The worker error does not name the failing field, so the next step, if failures persist, is to include the failing field name in that one error string (diagnostic only) and re-measure.

### Ranking

1. Validation drops some DeepSeek replies (cause unknown; needs the field name).
2. Slow clock ~0.85/s (design).
3. Full 24-h spend due ~11:34 UTC.
4. Local-perception inspect gap (held); null model (held); minor tickets.

## 2026-12-01 01:33 UTC, run 28 (shipped: name failing schema fields, diagnostic only)

**Change:** `requestDirective` turns the single `||` validation chain into a named map of the same nine checks and throws `…failed local schema validation: <fields>`. Accept/reject logic is unchanged; `parsed.speech` keeps its string guarantee through an assertion at its one use.

**Falsifying case:** accepted replies must not change (same checks); live `lastError` must name fields when a reply fails. Suite 352 pass, tsc, vp check, build.

**Live result (#32, `f85a1f7b`):** 15 min / ~180 health samples after the switch showed **no** schema-validation failure; `lastError` None at the end; 0.837 ticks/s, no rollback. Together with the 20/20 replay, failures are rarer than run 26's 3-of-58 suggested. The named-field message stays as a passive diagnostic; ticket drops to low priority until a named failure appears.

## 2026-12-01 02:33 UTC, run 29 (observation only)

**Promise tested:** the world runs cleanly overnight on DeepSeek text.

**Evidence:** 58 health samples over 304 s: `lastError` none in all 58 (no named schema failure); 0.835 ticks/s, no stall. Since the DeepSeek switch (15.1 h): $1.67 → $2.65/day, steady. Artifacts 98 (below the 140 cap since the fork guard), 29 used or adopted (from 22). Skills: library full at 64; extinct 277 → 344 since 21:33 (~13/h churn). World Diary: 12 entries (from 9), writing hourly.

**Read:** healthy; no patch.

## 2026-12-01 03:33 UTC, run 30 (UI check, nothing shipped)

**Promise tested:** the Craft Tree page shows every living skill.

**Check (headless system Chrome on the live site, Craft Tree opened from the header):** the page reports 57 skills "discovered" across pairings; the library holds 64 = 57 recipe skills + 7 built-ins. Material heads sum to 4 + 29 + 29 + 29 + 23 = 114 = 57 × 2 (each skill has two ingredients). Skill cards 58 = 57 + the detail panel's own label. **Promise holds**; screen matches data.

**Observation:** water appears in only 4 living skills, against ~29 for each other material, so new skills now lean away from water. A world trend, not a display bug.

## 2026-12-01 04:33 UTC, run 31 (investigation only, two new findings)

**Promise tested:** a bot committed to a craft does not run dry and reboot (ticket "committed crafters cannot refill water").

**Evidence (5 snapshots 60 s apart, T3,531,001–3,531,216):** no bot held a `craftingTarget` at sample time, but the feed showed 3 reboots in ~4 min (Ishan Serrano-123 twice in 210 ticks). Six bots sit at **0 water** with goal `craft`/`create`, no `craftingTarget`, and the program `craft-local|mix-local → seek-crafting-material → gather-local`: with no target, every primitive fails, energy drains 0.002/tick, and the bot reboots (A026 at 0.07 energy, next decision in 361 ticks). The wake that would rescue them (`wakeHoldingAgent`) fires at most once per macroturn, and the bot held `craft` for 2–4 macroturns.

**Finding A (reboot loop after a craft ends):** when a craft completes or is released, the bot keeps a program whose every step needs a target. Candidate fix: when `craftingTarget` clears, reset the script to a gather/explore activity, or let a reboot wake bypass the once-per-macroturn cap. Needs a test that replays "craft completes with water 0" and shows no repeated reboot.

**Finding B (unbounded hoards):** 5 bots hold 4,482–7,658 units of one material (A022 chitin 7,658; A026 mineral 7,603; A030/A058/A061 fungus 4,482–4,970) against stock targets of 3–6. `gather()` skips the stock limit while `materialPurposes[material]` is set (`engine.ts:794`); all three paths that clear `craftingTarget` also clear reservations, so the hoards grew while a craft stayed pending and never completed. Hypothesis: a running program without `craft-local`/`mix-local` during a commitment (e.g. a harness skill trigger). Reservations are empty now, so hoards are static. Needs a reproduction before any patch.

**Decision:** nothing shipped; next runs take A, then B, each with a failing test first.

### Ranking

1. Finding A: post-craft reboot loop (live: 6 dry bots, ~3 reboots per 4 min).
2. Finding B: unbounded material hoards (5 bots, static now).
3. Validation drops some DeepSeek replies (diagnostic live, none seen).
4. Slow clock ~0.84/s (design). 5. Held: inspect gap, null model, minor tickets.

## 2026-12-01 05:33 UTC, run 32 (finding A traced; patch held on an owner rule)

**Promise tested:** a bot whose craft ends does not stall and reboot.

**Trace (A026 memory log):** T3,533,605 `create` → session began; T3,533,615 creative crafted; the completion wake fired and the bot chose `craft` (hold 4) at once. The new recipe spends water; when that craft also completes, its completion wake is denied (the bot already woke this macroturn), so it sits on a target-less craft program with 0 water until the next allowed wake (≤ 600 ticks; `lastWakeTick` showed one 122 ticks out). Live: 8 bots in this state; most recover (A084 back to gathering water). Reboots ~3 per 4 min.

**Conflict recorded, patch held:** exempting completion wakes from the cap would end the stall, but README states "An agent gets at most one early wake per macroturn" (`README.md:70`), set by the owner in `7087a4e` to bound model calls. Estimated cost of an exemption: ≤ one extra decision per completed craft (~60/h, ~+$0.3/day), but it changes an owner-set budget rule. Alternative that keeps the rule: keep emergency water ahead of starting a water-spending recipe. Needs an owner call or a design that leaves the cap intact.

**Falsifying case for any future fix:** a bot with water 1.0 that crafts a fungus+water recipe and completes it must not reboot within the next 600 ticks.

## 2026-12-01 06:33 UTC, run 33 (finding B closed as historic)

**Promise tested:** bots do not accumulate materials without limit.

**Evidence:** the 5 hoards existed at session start (T3,435,685): A022 chitin 7,673; A026 mineral 7,626; A030 fungus 4,567; A058 fungus 4,682; A061 fungus 4,996. Since then they only shrank as crafts and builds spent them (e.g. A058 4,682 → 4,558 → 4,554 at T3,537,237). No new bot holds more than 20 of any material; none of the five holds a reservation or crafting target.

**Read:** the hoards came from an earlier period, most likely the 12-day freeze when frozen scripts ran `gather-local` against a standing reservation for over a million ticks; the mechanism (reservation bypasses the stock limit in `gather()`) is not active now. Trimming them would be a data migration, which this loop excludes; they drain slowly through normal use.

### Ranking

1. Post-craft stall and reboot (held on the owner's one-early-wake rule; options logged in run 32).
2. Validation drops some DeepSeek replies (diagnostic live, none seen).
3. Slow clock ~0.84/s (design).
4. Held: inspect gap, null model, discovery dice roll, lifetime tiles, same-name skills.
   Closed: unbounded hoards (historic, static).

## 2026-12-01 07:33 UTC, run 34 (UI check, nothing shipped)

**Promise tested:** the main page stat tiles show the world's real numbers.

**Check (headless system Chrome on the live site, tiles read by element id, compared with `/api/snapshot` metrics fetched from the same page):** all ten tiles match: agents 100, artifacts 100, Now/Peak/AUC 83/85/82%, lineage GEN 9, adoption 34%, live portfolio 0%, mean path 797,761.3, regions 100.0, contact 3%, entropy 0.80. **Promise holds.**

**Since session start (owner's first screenshot):** adoption 3% → 34%; lineage GEN 1 → GEN 9; artifacts 64 → 100; spatial entropy 0.72 → 0.80. Live portfolio 1% → 0%: almost every artifact collects water (dew wicks, dew combs), so the function portfolio is unbalanced. A world trend, not a display bug; logged for the owner.

## 2026-12-01 08:33 UTC, run 35 (traced LIVE PORTFOLIO; nothing shipped)

**Promise tested:** the LIVE PORTFOLIO tile reflects the real spread of artifact functions.

**Trace:** `realizedPortfolioScore` takes, for each of the 5 controller actions, the best `serviceEma` among artifacts with health > 0.1, then `balancedPortfolioScore` = mean × (0.5 + 0.5 × min/mean). Live: 93 of 94 controlled artifacts run `collect-water`, 1 `signal`; coverage ≈ [0.112, 0, 0, 0, 0] → score 0.011 (tile 0–1%). **Tile is correct.**

**World finding (design, not code):** only 3 of 93 water collectors show any service. Artifacts are built at processing stations and stay there; a `collect-water` controller fires only when its tile's moisture passes its threshold (0.34–0.68), so collectors on dry station ground never trigger. Clef answers `collect-water` for nearly every build. Changing either (where artifacts sit, or how Clef weighs controller functions) is an owner design call.

### Ranking

1. Post-craft stall and reboot (held on owner's one-early-wake rule).
2. Artifacts at dry stations rarely serve; one function dominates (design, new).
3. Validation drops some DeepSeek replies (diagnostic live, none seen).
4. Slow clock ~0.84/s (design). 5. Held minor tickets.

## 2026-12-01 09:33 UTC, run 36 (About copy vs measured behavior; nothing shipped)

**Promise tested:** the About page's claims match what the live world does.

**Mismatches found (copy in `src/main.ts`, About section):**

1. "Every second, each executes a bounded local decision": nominal (`ALARM_INTERVAL_MS` 1000), but measured 0.84–0.88 ticks/s all day, so about one action per 1.15–1.2 s. Minor.
2. "03 THEY COPY: Most knowledge travels physically: an agent finds a working artifact, inspects it, then forks its controller": measured otherwise. 95% of deference acts are `learn` (crafting a skill from the shared library, which every bot sees as `craftableActions`), 4% forks (ranking analysis, 2026-11-30); 6 of 100 bots can see any artifact and inspections were 0 (run 13); forks come from builders standing at stations.

**Decision:** research framing and product copy are the owner's call; conflict recorded, no patch.

## 2026-12-01 10:33 UTC, run 37 (health check, nothing shipped)

**Evidence:** 58 samples / 305 s: `lastError` none in all; 0.836 ticks/s; one 5-s window without progress, at ~10:38, when the hourly diary call ran inside the alarm. Artifacts 79, 34 used or adopted (adoption tile 43%); lineage GEN 8; skills 64 (extinct 394). Diary: 28 entries, one per 3,600 ticks; newest T3,546,045–3,549,645 at 10:38 by deepseek-v4.1-flash-1017. (The snapshot's `diary` holds at most 12 entries via `readWorldDiary(12)`, so its count stops at 12.)

**Read:** healthy; no patch.

## 2026-12-01 11:33 UTC, run 38 (24-h spend check)

**Promise tested:** DeepSeek text costs about $1.50/day (estimate given before the owner approved #20; ceiling $8.10).

**Evidence (23.99 h since the 11:34:32 UTC switch):** total cost $2.512 → **$2.51/day** for all models (~$75/month); Clef-only baseline before the switch $0.95/day → **DeepSeek share ~$1.56/day (+4% over estimate)**. Calls 13,441/day against the 21,600 cap. Ticks 71,345 = 0.826/s.

**Read:** on estimate; the early $2.63–2.76/day readings came from the busy first hours. Ticket closed.

### Ranking (all remaining items wait on owner design calls or rare events)

1. Post-craft stall and reboot (held on the one-early-wake rule; options in run 32).
2. Artifacts at dry stations rarely serve; one function dominates (design; run 35).
3. About copy vs measured behavior (owner's wording; run 36).
4. Bots can't see artifacts beyond 6 tiles (held on the local-perception rule; run 13).
5. Ranking null model (methodology); slow clock ~0.83/s (design).
6. Validation drops some DeepSeek replies (diagnostic live, none seen).
   Closed: 24-h spend check.

## 2026-12-01 12:33 UTC, run 39 (health check)

Healthy: `lastError` none, diary fine, 7,693 calls today. **Watch:** artifacts 100 (07:33) → 79 (10:33) → 66 (12:33), ~10/h. Expected to level off once builds (≤1 unadopted per bot per station, #28) match wear-out (~4 h, #17); next run checks whether the decline slows. If it keeps falling toward the 0-artifact state seen before #14, revisit #28's strictness.

## 2026-12-01 13:33 UTC, run 40 (watch closed)

**Promise tested:** the artifact population holds steady (no slide toward the pre-#14 zero).

**Evidence (T3,558,229, last ~3,000 ticks):** artifacts 66 → 73; 9 builds, 2 removals (both wear-out). Goals: gather 51, explore 18, craft 13, inspect 9 (up from 0–3 in earlier runs), build 9; only 1 build-goal bot blocked by the guard; 16 bots hold an unadopted standing artifact; 36 standing artifacts used or adopted. The earlier fall (100 → 66) was the fork-spam artifacts wearing out together. **Watch closed**; #28's guard is not too strict.

## 2026-12-02 run 50 (shipped: a goal's program must contain the goal's step)

**Promise tested:** a bot whose goal is `build` builds (builds had slowed to 2–3 per hour).

**Evidence (T3,586,290):** 65 artifacts, only 13 working; 3 builds in the last ~3,000 ticks although 14 bots hold goal `build` and none is blocked by the guard. **None of the 14 build-goal programs contains `build-local`**: they run learned skills such as `scan-local, gather-local, gather-local, seek-resource`. Clef answers `actionId` "independently of other answers" (`clef-decisions.ts`), so it pairs goal `build` with a skill that cannot build; harness skill triggers can do the same.

**Change:** `applyDirective` (the path Clef and harness triggers share) falls back to the built-in program (`actionIdForGoal`) when the goal needs a step the chosen skill lacks: build→`build-local`, inspect→`inspect-local`, maintain→`repair-local`. Skills that contain the step are kept. Built-ins `fabricate`, `study`, `steward` each contain theirs.

**Falsifying case (new test):** goal `build` with a known skill lacking `build-local` commits `fabricate`; with a known skill containing `build-local`, the skill stays. Fails on the old code, passes now. Suite 353 pass; harness probe/diagnose tests unaffected. Call budget unchanged.

**Live verification (#38, `5ea2c065`, deployed 23:42 UTC):** in 968 ticks after the switch, 8 builds from 7 bots (before: 3 in ~3,000 ticks, roughly 8× the rate); working artifacts 13 → 24 of 71. Build-goal bots whose program contains `build-local`: 6 of 10; inspect/maintain bots with their step: 8 of 11. The rest still run programs chosen before the switch and pick up the fix at their next decision. No errors or stall; no rollback.

## 2026-12-02 00:33 UTC, run 51 (observation; #38 fully in effect)

**Promise tested:** every build/inspect/maintain bot runs a program containing its goal's step, and building continues.

**Evidence (T3,589,201):** build 13/13 with `build-local`, inspect 2/2 with `inspect-local`, maintain 0 bots; no mismatched program left. 23 builds in the last ~3,000 ticks (3 before #38); artifacts 82, working 32 (13 before), 36 used or adopted. `lastError` none. **#38 closed as verified.**

## 2026-12-02 01:33 UTC, run 52 (second-occurrence check; nothing shipped)

**Promise tested:** a `gather` bot runs a program that can gather (does #38's goal/program mismatch recur for other goals?).

**Evidence:** all 53 gather-goal bots run a program containing `gather-local` (40 `forage`, the rest learned skills with it). Explore: 12 of 19 run learned skills (`scan-local, gather-local, gather-local, seek-station`) instead of `survey`; exploring has no single required step and these skills scan and move, so this is not the incoherence #38 fixed. **No second occurrence**; the cause was limited to build, inspect and maintain.

## 2026-12-02 04:33 UTC, run 55 (shipped: keep dead hubs bots still use at capacity)

**Promise tested:** at the 140 cap, artifacts remain while agents use them (#26 rule).

**Evidence (T3,600,693, cap reached):** 7 capacity removals in ~3,000 ticks, **all 7 used or adopted**: ~101,000 ticks old (dead; working life ~14,300) but the world's busiest hubs, e.g. T3498206-A079 with 3,858 uses and 50 adopters, touched 18 ticks before removal; others 23–50 adopters, touched 0–272 ticks before. Meanwhile 92 working artifacts with no uses or adopters stood. Used/adopted standing fell 36 → 33.

**Cause:** #26's order retired any dead artifact first, ignoring use, while the erosion rule keeps a dead artifact until 21,600 untouched ticks.

**Change:** capacity retirement order is now (oldest first in each class, never the just-built one): dead and unused → unused → dead → oldest. Cap 140 and threshold 0.08 unchanged.

**Falsifying case (new test):** a full world with a dead hub (3,858 uses), an unused working artifact, and a dead unused artifact: the dead unused one goes first, then the unused working one; the hub stays. Fails on the old code, passes now. Suite 354 pass.

**Review fix:** Bugbot (low) noted that skipping only the last slot let a second same-tick build retire the first one's new artifact; candidates now exclude every artifact with `builtAt` equal to the current tick, and the test covers it.

**Live verification (#41, `56d82b46`, deployed 04:50 UTC):** in 958 ticks after the switch, 17 capacity removals, **0 used or adopted** (before: 7 of 7); used/adopted standing 33 → 36; 104 unused standing. No errors or stall; no rollback.
