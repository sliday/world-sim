# Ranking analysis, 2026-11-30

Source: `/api/hierarchy` at T3,476,910 and the live `/ranking` page (headless Chrome), which agree: 788 deference links, prestige Gini 0.80, top 10% share 63%, transitivity 0.91, 60 bots ranked, 40 at the floor (0.15), King: Temi Sousa-240 (A011).

## What prestige measures today

Prestige is PageRank over deference acts (`method`: adopt 1, inspect 1, maintain 1, fork 3, lineage 1, learn 3). Of 883 acts received across all bots:

| Act                                 | Count | Share |
| ----------------------------------- | ----- | ----- |
| learn (crafted another bot's skill) | 839   | 95%   |
| fork                                | 35    | 4%    |
| lineage                             | 5     | <1%   |
| adopt                               | 2     | <1%   |
| maintain                            | 2     | <1%   |
| inspect                             | 0     | 0%    |

The ranking is a skill-authorship leaderboard. Nine of the top 10 earn their rank only from `learn` links; #10 A003 is the only one with artifact credit (3 forks, 1 lineage link, 5 artifacts made). Seven of the 16 bots with a living skill sit in the top 10, and #4 A092 ranks on a skill that is now extinct (fossils keep their learners, by design).

| Rank | Bot                    | Prestige | Deferrers | learn | Skills       | Artifacts |
| ---- | ---------------------- | -------- | --------- | ----- | ------------ | --------- |
| 1    | A011 Temi Sousa-240    | 11.05    | 79        | 128   | 2 (42 uses)  | 0         |
| 2    | A022 Ximena Gomes-236  | 9.01     | 70        | 76    | 1            | 0         |
| 3    | A012 Ishan Serrano-123 | 6.97     | 69        | 69    | 1            | 0         |
| 4    | A092 Efe Yilmaz-200    | 4.26     | 45        | 45    | 0 (extinct)  | 0         |
| 5    | A078 Ines Aguilar-169  | 4.17     | 46        | 49    | 1            | 0         |
| 6    | A039 Alex Wong-179     | 4.11     | 46        | 46    | 1 (160 uses) | 0         |

## How it moved this session

| Tick                | Event                            | Links                         | Gini  | Top 10% | Transitivity | Leaders                       |
| ------------------- | -------------------------------- | ----------------------------- | ----- | ------- | ------------ | ----------------------------- |
| 3,299,919–3,436,719 | frozen world                     | 383–384, flat for ~137k ticks | 0.80  | 64.6%   | 0.85         | A022 11.1, A092 9.1, A011 7.0 |
| 3,445,119           | after #13 (decisions unfrozen)   | 410                           | 0.795 | 62.9%   | 0.88         | same order                    |
| 3,460,719           | before #14                       | 418                           | 0.780 | 61.2%   | 0.85         | same order                    |
| 3,463,719           | after #14 (crafting returns)     | 515                           | 0.798 | 64.3%   | 0.87         | A011 takes #1                 |
| 3,469,719           |                                  | 641                           | 0.812 | 67.5%   | 0.90         | A011 12.0                     |
| 3,476,319           | after #17 (artifacts last hours) | 771                           | 0.802 | 62.7%   | 0.90         | A011 11.1, A022 9.0, A012 7.0 |

- The flat 383-link stretch is the frozen world: no decisions committed, so nobody crafted.
- Links doubled (383 → 788) once #14 brought crafting back. New crafts mostly learned existing skills, so prestige flowed to incumbent authors and A011 overtook A022.
- Five history points (T3,458,919–3,461,319) have no lineage depth: those are the hours when the world held 0 artifacts. After #17, fork lineage returned to generation 3.

## Caveat on "concentrated beyond chance"

The page reports Gini 0.80 against a chance 95th percentile of 0.28 (p = 0.01). The null model (`out-preserving-target-shuffle`) re-aims each link at any random bot. A `learn` link can only point at a skill author, and only 16 bots hold living skills (plus fossil authors). Because 95% of links are `learn`, much of the measured concentration follows from who authored skills, not from bots choosing whom to follow. A fairer null would shuffle each link only among bots that could receive that act type (authors for `learn`, artifact makers for `fork` and `adopt`). That is a methodology change; it is logged as a ticket, not patched.

Transitivity 0.91 has the same root: learners point at authors and authors rarely learn from their learners, so a ladder appears by construction.

## What would make the ranking reflect artifact use

Adoption, inspection, and maintenance are near zero (2, 0, 2 acts). Only 2 of 100 bots chose `inspect` in the last snapshot, and forking does not count as a use. With artifacts now lasting ~4 h (#17), the next signal to watch is whether `inspect`/`adopt` acts start to appear. If they stay at zero, the cause is the decision menu, not artifact lifetime.
