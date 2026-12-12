import { canBuild, isBuildBlockedAtStation, nearestProcessingStation, stockTarget } from "./engine";
import {
  tileAtWrapped,
  wrappedDelta,
  wrappedDistance,
  type IPossessedPose,
} from "./possession-sandbox";
import {
  WORLD_HEIGHT,
  WORLD_WIDTH,
  type Agent,
  type Artifact,
  type MaterialKind,
  type PublicWorldSnapshot,
  type Station,
  type TerrainKind,
} from "./types";

const AGENT_ID_PATTERN = /^A\d{3}$/u;
const PROCESSING_RADIUS_TILES = Math.sqrt(18);
const INSPECT_RADIUS_TILES = Math.sqrt(5);
const SPEECH_RADIUS_TILES = 8;

const MATERIAL_FOR_TERRAIN: Readonly<Partial<Record<TerrainKind, MaterialKind>>> = {
  tidal: "water",
  fungus: "fungus",
  mineral: "mineral",
  cellulose: "cellulose",
  chitin: "chitin",
};

/** Physical precondition readiness for each manual visor hotbar action. */
export interface IActionReadiness {
  gather: boolean;
  gatherHint: string;
  build: boolean;
  buildHint: string;
  inspect: boolean;
  inspectHint: string;
  repair: boolean;
  repairHint: string;
  speak: boolean;
  speakHint: string;
}

/** One searchable result in the `/` / `⌘K` Quick-Jump Command Palette. */
export interface IQuickJumpResult {
  kind: "agent" | "artifact" | "station";
  id: string;
  title: string;
  subtitle: string;
  x: number;
  y: number;
}

/** Normalized heading-up blip for the circular 3D visor mini-radar. */
export interface IRadarBlip {
  kind: "agent" | "artifact" | "station";
  id: string;
  /** Horizontal offset in `[-1, 1]` (`+1` = starboard/right). */
  rx: number;
  /** Vertical offset in `[-1, 1]` (`-1` = directly ahead). */
  ry: number;
  /** Accent hint (e.g. material or station kind). */
  accent?: string;
}

/** Atmospheric sky & lighting parameters synced to world storm phase and local tile. */
export interface IAtmosphereMood {
  /** Sun elevation factor in `[0.18, 0.72]`. */
  sunElevation: number;
  /** Sun azimuth angle in radians. */
  sunAzimuth: number;
  /** Storm mistiness in `[0, 1]` driven by real tick storm wave + local moisture/contamination. */
  storminess: number;
  /** Atmospheric exponential fog density for Three.js `FogExp2`. */
  fogDensity: number;
  /** Renderer exposure adjustment. */
  exposure: number;
}

/** Live parent→child artifact lineage pair for 2D/3D ancestry rendering. */
export interface IArtifactLineageLink {
  parent: Artifact;
  child: Artifact;
}

/** Dotted intent tether from a selected bot to its active working target on the 2D map. */
export interface IAgentTetherTarget {
  x: number;
  y: number;
  kind: "artifact" | "station";
  label: string;
}

/** Parse deep-link query parameters (`?bot=A014`, `?possess=A014`) with strict ID validation. */
export function parseDeepLinkParams(search: string): { botId?: string; possessId?: string } {
  const params = new URLSearchParams(search);
  const rawBot = params.get("bot")?.trim().toUpperCase();
  const rawPossess = params.get("possess")?.trim().toUpperCase();
  return {
    ...(rawBot && AGENT_ID_PATTERN.test(rawBot) ? { botId: rawBot } : {}),
    ...(rawPossess && AGENT_ID_PATTERN.test(rawPossess) ? { possessId: rawPossess } : {}),
  };
}

/**
 * Evaluate exact deterministic physical preconditions for each manual visor
 * action so the hotbar gently glows only when an action will succeed right here.
 */
export function computeActionReadiness(
  world: Pick<
    PublicWorldSnapshot,
    "terrain" | "stations" | "artifacts" | "agents" | "interactionCondition"
  >,
  agent: Agent,
  x: number,
  y: number,
): IActionReadiness {
  const tile = tileAtWrapped(world, x, y);
  const tileMat = MATERIAL_FOR_TERRAIN[tile.terrain];
  let gatherReady = false;
  let gatherHint = "Move onto a resource biome to gather";
  if (tileMat) {
    const cap = stockTarget(tileMat, agent.energy);
    const neededCraft =
      agent.craftingTarget !== undefined &&
      agent.craftingTarget.ingredients.includes(tileMat) &&
      agent.inventory[tileMat] < 4;
    if (tile.richness < 0.08) {
      gatherHint = `${tileMat.toUpperCase()} seam depleted here`;
    } else if (!neededCraft && agent.inventory[tileMat] >= cap) {
      gatherHint = `${tileMat.toUpperCase()} stock full (${agent.inventory[tileMat].toFixed(1)}/${cap})`;
    } else {
      gatherReady = true;
      gatherHint = `Gather ${tileMat.toUpperCase()} (${Math.round(tile.richness * 100)}% rich)`;
    }
  }

  let buildReady = false;
  let buildHint = "Need ≥5 of a material + ≥1.5 water near its station";
  const buildMat = canBuild(agent);
  if (buildMat) {
    const station = nearestProcessingStation(
      { ...agent, x: Math.floor(x), y: Math.floor(y) },
      world as Parameters<typeof nearestProcessingStation>[1],
      buildMat,
    );
    if (station) {
      const dist = wrappedDistance(x, y, station.x + 0.5, station.y + 0.5);
      if (dist > PROCESSING_RADIUS_TILES) {
        buildHint = `${station.kind.toUpperCase()} station ${dist.toFixed(1)}t away`;
      } else if (isBuildBlockedAtStation(agent, world, station.id)) {
        buildHint = `Your unadopted artifact already stands at ${station.kind.toUpperCase()}`;
      } else {
        buildReady = true;
        buildHint = `Build ${buildMat.toUpperCase()} construct at ${station.kind.toUpperCase()}`;
      }
    }
  }

  let nearestArtifact: Artifact | undefined;
  let nearestArtifactDist = Number.POSITIVE_INFINITY;
  for (const artifact of world.artifacts) {
    const dist = wrappedDistance(x, y, artifact.x + 0.5, artifact.y + 0.5);
    if (dist < nearestArtifactDist) {
      nearestArtifactDist = dist;
      nearestArtifact = artifact;
    }
  }

  const inArtifactRange =
    nearestArtifact !== undefined && nearestArtifactDist <= INSPECT_RADIUS_TILES;
  const inspectReady = inArtifactRange;
  const inspectHint = inArtifactRange
    ? `Inspect ${nearestArtifact!.name}`
    : "Approach within 2.2 tiles of an artifact";

  const repairReady = inArtifactRange && agent.inventory.water >= 0.2;
  const repairHint = !inArtifactRange
    ? "Approach within 2.2 tiles of an artifact"
    : agent.inventory.water < 0.2
      ? "Need ≥0.2 water to repair"
      : `Repair ${nearestArtifact!.name} (-0.2 water)`;

  let nearestPeer: Agent | undefined;
  let nearestPeerDist = Number.POSITIVE_INFINITY;
  for (const other of world.agents) {
    if (other.id === agent.id) continue;
    const dist = wrappedDistance(x, y, other.x + 0.5, other.y + 0.5);
    if (dist < nearestPeerDist) {
      nearestPeerDist = dist;
      nearestPeer = other;
    }
  }
  const speakReady =
    world.interactionCondition !== "no-communication" &&
    nearestPeer !== undefined &&
    nearestPeerDist <= SPEECH_RADIUS_TILES;
  const speakHint = speakReady
    ? `Broadcast to ${nearestPeer!.name} (${nearestPeerDist.toFixed(1)}t)`
    : "No bot within 8 tiles to hear";

  return {
    gather: gatherReady,
    gatherHint,
    build: buildReady,
    buildHint,
    inspect: inspectReady,
    inspectHint,
    repair: repairReady,
    repairHint,
    speak: speakReady,
    speakHint,
  };
}

/**
 * Search bots, artifacts, and processing stations for the Quick-Jump Palette.
 * Ranks exact ID matches first, then prefix matches, then substring matches.
 */
export function searchWorldEntities(
  snapshot: Pick<PublicWorldSnapshot, "agents" | "artifacts" | "stations">,
  rawQuery: string,
  limit = 12,
): IQuickJumpResult[] {
  const query = rawQuery.trim().toLowerCase();
  const scored: Array<{ score: number; item: IQuickJumpResult }> = [];

  const rankText = (haystack: string, exactKey?: string): number => {
    if (!query) return 50;
    const lower = haystack.toLowerCase();
    if (exactKey && exactKey.toLowerCase() === query) return 0;
    if (lower.startsWith(query)) return 1;
    const idx = lower.indexOf(query);
    return idx >= 0 ? 2 + idx * 0.01 : -1;
  };

  for (const agent of snapshot.agents) {
    const score = Math.min(
      ...[
        rankText(agent.id, agent.id),
        rankText(agent.name, agent.name),
        rankText(`${agent.name} ${agent.id} ${agent.mode}`),
      ].filter((value) => value >= 0),
    );
    if (!Number.isFinite(score)) continue;
    scored.push({
      score,
      item: {
        kind: "agent",
        id: agent.id,
        title: `${agent.name} · ${agent.id}`,
        subtitle: `${agent.mode.toUpperCase()} · ${Math.round(agent.energy * 100)}% ENERGY · (${agent.x}, ${agent.y})`,
        x: agent.x,
        y: agent.y,
      },
    });
  }

  for (const station of snapshot.stations) {
    const score = rankText(`${station.kind} station ${station.id}`, station.kind);
    if (score < 0) continue;
    scored.push({
      score: score + 0.25,
      item: {
        kind: "station",
        id: station.id,
        title: `${station.kind.toUpperCase()} STATION`,
        subtitle: `PROCESSING MONOLITH · (${station.x}, ${station.y})`,
        x: station.x,
        y: station.y,
      },
    });
  }

  for (const artifact of snapshot.artifacts) {
    const score = rankText(
      `${artifact.name} ${artifact.id} ${artifact.material} ${artifact.creatorId} gen ${artifact.generation}`,
      artifact.id,
    );
    if (score < 0) continue;
    scored.push({
      score: score + 0.5,
      item: {
        kind: "artifact",
        id: artifact.id,
        title: artifact.name,
        subtitle: `${artifact.material.toUpperCase()} · GEN ${artifact.generation} · ${Math.round(artifact.health * 100)}% HP · BY ${artifact.creatorId}`,
        x: artifact.x,
        y: artifact.y,
      },
    });
  }

  return scored
    .sort(
      (first, second) =>
        first.score - second.score || first.item.title.localeCompare(second.item.title),
    )
    .slice(0, limit)
    .map((entry) => entry.item);
}

/**
 * Project nearby stations, artifacts, and bots into a heading-up circular
 * radar scope (`[-1, 1]` radius, `-ry` directly ahead of the visor).
 */
export function buildRadarBlips(
  world: Pick<PublicWorldSnapshot, "agents" | "artifacts" | "stations">,
  pose: IPossessedPose,
  possessedId: string,
  maxRangeTiles = 22,
): IRadarBlip[] {
  const sinY = Math.sin(pose.yaw);
  const cosY = Math.cos(pose.yaw);
  const blips: IRadarBlip[] = [];

  const project = (gx: number, gy: number): { rx: number; ry: number } | null => {
    const dx = wrappedDelta(pose.x, gx, WORLD_WIDTH);
    const dy = wrappedDelta(pose.y, gy, WORLD_HEIGHT);
    const dist = Math.hypot(dx, dy);
    if (dist > maxRangeTiles) return null;
    // Forward = (-sinY, -cosY), Right = (cosY, -sinY).
    const right = dx * cosY - dy * sinY;
    const forward = -dx * sinY - dy * cosY;
    return {
      rx: right / maxRangeTiles,
      ry: -forward / maxRangeTiles,
    };
  };

  for (const station of world.stations) {
    const projected = project(station.x + 0.5, station.y + 0.5);
    if (projected) {
      blips.push({ kind: "station", id: station.id, ...projected, accent: station.kind });
    }
  }
  for (const artifact of world.artifacts) {
    const projected = project(artifact.x + 0.5, artifact.y + 0.5);
    if (projected) {
      blips.push({ kind: "artifact", id: artifact.id, ...projected, accent: artifact.material });
    }
  }
  for (const agent of world.agents) {
    if (agent.id === possessedId) continue;
    const projected = project(agent.x + 0.5, agent.y + 0.5);
    if (projected) {
      blips.push({ kind: "agent", id: agent.id, ...projected, accent: agent.mode });
    }
  }
  return blips;
}

/**
 * Compute subtle alien atmospheric lighting and storm mist parameters synced
 * to the simulation's real `tick / 260` weather cycle and local tile telemetry.
 */
export function computeStormAtmosphere(
  tick: number,
  moisture: number,
  contamination: number,
): IAtmosphereMood {
  const cycle = (tick % 3_600) / 3_600; // smooth ~1-hour planetary solar sweep
  const sunAzimuth = cycle * Math.PI * 2;
  const sunElevation = 0.24 + 0.44 * (0.5 + 0.5 * Math.sin(sunAzimuth - Math.PI * 0.25));
  const stormWave = 0.5 + 0.5 * Math.sin(tick / 260);
  const storminess = Math.max(
    0,
    Math.min(1, stormWave * 0.45 + moisture * 0.25 + contamination * 0.45),
  );
  return {
    sunElevation,
    sunAzimuth,
    storminess,
    fogDensity: 0.0115 + storminess * 0.0045,
    exposure: 1.06 + sunElevation * 0.24 - storminess * 0.08,
  };
}

/** Resolve all live `parent -> child` artifact ancestry links for 2D/3D lineage threads. */
export function findArtifactLineagePairs(artifacts: readonly Artifact[]): IArtifactLineageLink[] {
  const byId = new Map(artifacts.map((artifact) => [artifact.id, artifact]));
  const pairs: IArtifactLineageLink[] = [];
  for (const child of artifacts) {
    if (!child.parentId) continue;
    const parent = byId.get(child.parentId);
    if (parent && parent.id !== child.id) pairs.push({ parent, child });
  }
  return pairs;
}

/**
 * Resolve a selected bot's active physical target on the 2D orbital map so a
 * delicate intent tether can visually connect bot → station or bot → artifact.
 */
export function selectedAgentTetherTarget(
  snapshot: Pick<PublicWorldSnapshot, "artifacts" | "stations">,
  agent: Agent,
): IAgentTetherTarget | null {
  if (agent.mode === "fabricating" || agent.directive.goal === "build") {
    const mat = canBuild(agent) ?? agent.directive.targetMaterial;
    const station: Station | undefined = nearestProcessingStation(
      agent,
      snapshot as Parameters<typeof nearestProcessingStation>[1],
      mat,
    );
    if (station) {
      return { x: station.x, y: station.y, kind: "station", label: station.kind.toUpperCase() };
    }
  }
  if (
    agent.mode === "maintaining" ||
    agent.mode === "forking" ||
    agent.directive.goal === "inspect" ||
    agent.directive.goal === "maintain"
  ) {
    let closest: Artifact | undefined;
    let bestDist = Number.POSITIVE_INFINITY;
    for (const artifact of snapshot.artifacts) {
      const dist = wrappedDistance(agent.x, agent.y, artifact.x, artifact.y);
      if (dist < bestDist) {
        bestDist = dist;
        closest = artifact;
      }
    }
    if (closest && bestDist <= 28) {
      return { x: closest.x, y: closest.y, kind: "artifact", label: closest.name };
    }
  }
  return null;
}
