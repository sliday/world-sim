import {
  advanceWorld,
  executeManualAction,
  hydrateWorldFromSnapshot,
  movePossessedAgent,
  publicSnapshot,
  type IManualActionOutcome,
  type ManualActionKind,
} from "./engine";
import {
  WORLD_HEIGHT,
  WORLD_WIDTH,
  type Agent,
  type Artifact,
  type ControllerAction,
  type PublicWorldSnapshot,
  type Station,
  type TerrainKind,
  type Tile,
  type WorldState,
} from "./types";

/** Meters per simulation grid tile in the 3D procedural planet. */
export const TILE_WORLD_SCALE = 4;

/** Sea level in world meters; deep-water and tidal shores shimmer around this plane. */
export const WATER_SURFACE_Y = -0.32;

/** First-person visor eye height above the ground/water hover plane in meters. */
export const BOT_EYE_HEIGHT = 1.95;

/** Possession session mode: live authoritative stream or forked local sandbox. */
export type PossessionMode = "spectate" | "sandbox";

/** Movement input bitset sampled each animation frame. */
export interface IMovementInput {
  forward: boolean;
  backward: boolean;
  left: boolean;
  right: boolean;
  sprint: boolean;
  jump: boolean;
}

/** Continuous 3D ground/hover kinematics for the possessed bot. */
export interface IPossessedPose {
  /** Continuous toroidal grid X in `[0, WORLD_WIDTH)`. */
  x: number;
  /** Continuous toroidal grid Y in `[0, WORLD_HEIGHT)`. */
  y: number;
  /** Vertical hop/hover offset above terrain/water floor in meters. */
  altitude: number;
  /** Vertical velocity in meters/second. */
  vy: number;
  /** Three.js Y-up yaw in radians (`0` = North `-Z`, `-PI/2` = East `+X`). */
  yaw: number;
  /** Camera pitch in radians (`[-1.25, 1.25]`). */
  pitch: number;
  /** Smoothed horizontal speed in tiles/sec for subtle visor bob. */
  speed: number;
}

/** Compass landmark pin projected onto the top visor bearing strip. */
export interface ICompassBeacon {
  id: string;
  kind: "station" | "artifact";
  label: string;
  sublabel: string;
  /** Signed degrees relative to camera heading (`-180..+180`, positive = right). */
  relativeDeg: number;
  /** Toroidal distance in grid tiles. */
  distanceTiles: number;
}

/** Target under the center Analysis Visor reticle. */
export type IVisorScanTarget =
  | {
      kind: "agent";
      id: string;
      title: string;
      subtitle: string;
      detail: string;
      distanceTiles: number;
    }
  | {
      kind: "artifact";
      id: string;
      title: string;
      subtitle: string;
      detail: string;
      distanceTiles: number;
    }
  | {
      kind: "station";
      id: string;
      title: string;
      subtitle: string;
      detail: string;
      distanceTiles: number;
    }
  | {
      kind: "tile";
      id: string;
      title: string;
      subtitle: string;
      detail: string;
      distanceTiles: number;
    };

/** Full snapshot of HUD state exposed to the visor overlay. */
export interface IPossessionHudState {
  mode: PossessionMode;
  tick: number;
  agent: Agent;
  tile: Tile;
  pose: IPossessedPose;
  compassDeg: number;
  beacons: ICompassBeacon[];
  scanTarget: IVisorScanTarget | null;
  nearbySpeech: Array<{ fromId: string; fromName: string; text: string; tick: number }>;
  lastOutcome: IManualActionOutcome | null;
}

const TERRAIN_BASE_ELEVATION: Readonly<Record<TerrainKind, number>> = {
  "deep-water": -1.45,
  tidal: -0.22,
  plain: 0.42,
  fungus: 0.25,
  mineral: 1.55,
  cellulose: 0.72,
  chitin: 1.12,
};

/** Wrap a continuous coordinate cleanly onto `[0, size)`. */
export function wrapCoord(value: number, size: number): number {
  const mod = value % size;
  return mod < 0 ? mod + size : mod;
}

/** Shortest signed toroidal displacement from `from` to `to` on a ring of length `size`. */
export function wrappedDelta(from: number, to: number, size: number): number {
  let delta = (to - from) % size;
  if (delta > size / 2) delta -= size;
  if (delta < -size / 2) delta += size;
  return delta;
}

/** Toroidal Euclidean distance in grid tiles between two world points. */
export function wrappedDistance(ax: number, ay: number, bx: number, by: number): number {
  const dx = wrappedDelta(ax, bx, WORLD_WIDTH);
  const dy = wrappedDelta(ay, by, WORLD_HEIGHT);
  return Math.hypot(dx, dy);
}

/** Deterministic 2D hash noise in `[0, 1]` on integer toroidal grid coordinates. */
export function toroidalHash(seed: number, ix: number, iy: number): number {
  const x = ((ix % WORLD_WIDTH) + WORLD_WIDTH) % WORLD_WIDTH;
  const y = ((iy % WORLD_HEIGHT) + WORLD_HEIGHT) % WORLD_HEIGHT;
  let h = (seed ^ Math.imul(x + 37, 374761393) ^ Math.imul(y + 17, 668265263)) >>> 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177) >>> 0;
  return ((h ^ (h >>> 16)) >>> 0) / 4294967295;
}

function smoothstep(t: number): number {
  return t * t * (3 - 2 * t);
}

/** Bilinearly interpolated periodic value noise on the world torus. */
function periodicNoise(seed: number, x: number, y: number, freq: number): number {
  const sx = wrapCoord(x, WORLD_WIDTH) * freq;
  const sy = wrapCoord(y, WORLD_HEIGHT) * freq;
  const x0 = Math.floor(sx);
  const y0 = Math.floor(sy);
  const fx = smoothstep(sx - x0);
  const fy = smoothstep(sy - y0);
  const periodX = Math.max(1, Math.round(WORLD_WIDTH * freq));
  const periodY = Math.max(1, Math.round(WORLD_HEIGHT * freq));
  const h = (gx: number, gy: number) =>
    toroidalHash(seed, ((gx % periodX) + periodX) % periodX, ((gy % periodY) + periodY) % periodY);
  const n00 = h(x0, y0);
  const n10 = h(x0 + 1, y0);
  const n01 = h(x0, y0 + 1);
  const n11 = h(x0 + 1, y0 + 1);
  return (n00 * (1 - fx) + n10 * fx) * (1 - fy) + (n01 * (1 - fx) + n11 * fx) * fy;
}

/** Read a wrapped tile safely from any snapshot or world state. */
export function tileAtWrapped(
  world: Pick<PublicWorldSnapshot, "terrain">,
  x: number,
  y: number,
): Tile {
  const tx = Math.floor(wrapCoord(x, WORLD_WIDTH));
  const ty = Math.floor(wrapCoord(y, WORLD_HEIGHT));
  return world.terrain[ty * WORLD_WIDTH + tx]!;
}

function rawTileHeight(tile: Tile): number {
  const base = TERRAIN_BASE_ELEVATION[tile.terrain];
  if (tile.terrain === "deep-water") return base - (1 - tile.moisture) * 0.25;
  if (tile.terrain === "tidal") return base + tile.richness * 0.14;
  if (tile.terrain === "mineral") return base + tile.richness * 1.15;
  if (tile.terrain === "chitin") return base + tile.richness * 0.85;
  return base + tile.richness * 0.45 - tile.moisture * 0.15;
}

/**
 * Sample the continuous procedural terrain elevation (in meters) at any
 * toroidal grid coordinate `(x, y)`. Shared identically by the 3D terrain mesh,
 * flora/station/artifact placement, and first-person camera physics.
 */
export function sampleTerrainHeight(
  world: Pick<PublicWorldSnapshot, "terrain" | "seed">,
  x: number,
  y: number,
): number {
  // Sample centered on tile midpoints `(tx + 0.5, ty + 0.5)` so tile centers match peaks cleanly.
  const gx = wrapCoord(x - 0.5, WORLD_WIDTH);
  const gy = wrapCoord(y - 0.5, WORLD_HEIGHT);
  const x0 = Math.floor(gx);
  const y0 = Math.floor(gy);
  const fx = smoothstep(gx - x0);
  const fy = smoothstep(gy - y0);

  const h00 = rawTileHeight(tileAtWrapped(world, x0, y0));
  const h10 = rawTileHeight(tileAtWrapped(world, x0 + 1, y0));
  const h01 = rawTileHeight(tileAtWrapped(world, x0, y0 + 1));
  const h11 = rawTileHeight(tileAtWrapped(world, x0 + 1, y0 + 1));

  const blended = (h00 * (1 - fx) + h10 * fx) * (1 - fy) + (h01 * (1 - fx) + h11 * fx) * fy;
  // Subtle seeded alien hills and micro-ridges damped underwater.
  const ridge = (periodicNoise(world.seed ^ 0x51a7, x, y, 0.5) - 0.5) * 0.9;
  const micro = (periodicNoise(world.seed ^ 0x2c91, x, y, 1) - 0.5) * 0.28;
  const landFactor = blended < -0.55 ? 0.2 : 1;
  return blended + (ridge + micro) * landFactor;
}

/** Hover floor height in meters: glides smoothly over ocean surface when traversing water. */
export function sampleWalkFloorHeight(
  world: Pick<PublicWorldSnapshot, "terrain" | "seed">,
  x: number,
  y: number,
): number {
  return Math.max(WATER_SURFACE_Y + 0.14, sampleTerrainHeight(world, x, y));
}

/** Convert Three.js Y-up yaw (`0 = North`) to compass degrees clockwise from North (`0..360`). */
export function yawToCompassDeg(yaw: number): number {
  return ((((-yaw * 180) / Math.PI) % 360) + 360) % 360;
}

/** Compute signed relative bearing (`-180..+180`, positive = right) from bot pose to `(tx, ty)`. */
export function relativeBearingDeg(pose: IPossessedPose, tx: number, ty: number): number {
  const dx = wrappedDelta(pose.x, tx, WORLD_WIDTH);
  const dy = wrappedDelta(pose.y, ty, WORLD_HEIGHT);
  const azimuth = ((Math.atan2(dx, -dy) * 180) / Math.PI + 360) % 360;
  const heading = yawToCompassDeg(pose.yaw);
  return ((azimuth - heading + 540) % 360) - 180;
}

/** Advance first-person toroidal movement and vertical hover-hop kinematics by `dt` seconds. */
export function stepPlayerMovement(
  pose: IPossessedPose,
  input: IMovementInput,
  dtSeconds: number,
  world: Pick<PublicWorldSnapshot, "terrain" | "seed">,
): void {
  const dt = Math.min(0.1, Math.max(0, dtSeconds));
  const moveForward = (input.forward ? 1 : 0) - (input.backward ? 1 : 0);
  const moveRight = (input.right ? 1 : 0) - (input.left ? 1 : 0);

  // Camera forward on grid is (-sin(yaw), -cos(yaw)); right is (cos(yaw), -sin(yaw)).
  const sinY = Math.sin(pose.yaw);
  const cosY = Math.cos(pose.yaw);
  let vx = -sinY * moveForward + cosY * moveRight;
  let vy = -cosY * moveForward - sinY * moveRight;
  const mag = Math.hypot(vx, vy);
  if (mag > 0) {
    vx /= mag;
    vy /= mag;
  }

  const currentTile = tileAtWrapped(world, pose.x, pose.y);
  const waterDrag = currentTile.terrain === "deep-water" ? 0.8 : 1;
  const baseSpeed = input.sprint ? 5.6 : 3.2; // grid tiles per second
  const speed = mag > 0 ? baseSpeed * waterDrag : 0;

  pose.x = wrapCoord(pose.x + vx * speed * dt, WORLD_WIDTH);
  pose.y = wrapCoord(pose.y + vy * speed * dt, WORLD_HEIGHT);
  pose.speed = pose.speed + (speed - pose.speed) * Math.min(1, dt * 10);

  // Low-gravity alien hop / hover boost.
  if (input.jump && pose.altitude <= 0.02) {
    pose.vy = 6.2;
  }
  pose.vy -= 14.5 * dt;
  pose.altitude += pose.vy * dt;
  if (pose.altitude <= 0) {
    pose.altitude = 0;
    pose.vy = 0;
  }
}

/** Compute nearby processing stations and artifacts sorted for the top visor compass bar. */
export function computeCompassBeacons(
  world: Pick<PublicWorldSnapshot, "stations" | "artifacts">,
  pose: IPossessedPose,
): ICompassBeacon[] {
  const stations: ICompassBeacon[] = world.stations.map((station: Station) => ({
    id: station.id,
    kind: "station",
    label: station.kind.toUpperCase(),
    sublabel: `${station.x},${station.y}`,
    relativeDeg: relativeBearingDeg(pose, station.x + 0.5, station.y + 0.5),
    distanceTiles: wrappedDistance(pose.x, pose.y, station.x + 0.5, station.y + 0.5),
  }));

  const nearbyArtifacts: ICompassBeacon[] = world.artifacts
    .map((artifact: Artifact) => ({
      id: artifact.id,
      kind: "artifact" as const,
      label: artifact.name,
      sublabel: `G${artifact.generation}`,
      relativeDeg: relativeBearingDeg(pose, artifact.x + 0.5, artifact.y + 0.5),
      distanceTiles: wrappedDistance(pose.x, pose.y, artifact.x + 0.5, artifact.y + 0.5),
    }))
    .filter((entry) => entry.distanceTiles <= 18)
    .sort((a, b) => a.distanceTiles - b.distanceTiles)
    .slice(0, 6);

  return [...stations, ...nearbyArtifacts];
}

/**
 * Identify what the player's Analysis Visor reticle is currently pointing at
 * (a nearby bot, artifact, processing station, or the terrain tile ahead).
 */
export function scanLookTarget(
  world: Pick<PublicWorldSnapshot, "terrain" | "seed" | "agents" | "artifacts" | "stations">,
  pose: IPossessedPose,
  possessedId: string,
): IVisorScanTarget | null {
  const sinY = Math.sin(pose.yaw);
  const cosY = Math.cos(pose.yaw);
  const cosP = Math.cos(pose.pitch);
  const dirX = -sinY * cosP;
  const dirY = Math.sin(pose.pitch);
  const dirZ = -cosY * cosP;
  const eyeY = sampleWalkFloorHeight(world, pose.x, pose.y) + pose.altitude + BOT_EYE_HEIGHT;

  let bestScore = Number.POSITIVE_INFINITY;
  let bestTarget: IVisorScanTarget | null = null;

  const consider = (
    gx: number,
    gy: number,
    worldHeightOffset: number,
    hitRadiusMeters: number,
    maxRangeTiles: number,
    buildTarget: (distTiles: number) => IVisorScanTarget,
  ) => {
    const dxTiles = wrappedDelta(pose.x, gx, WORLD_WIDTH);
    const dyTiles = wrappedDelta(pose.y, gy, WORLD_HEIGHT);
    const distTiles = Math.hypot(dxTiles, dyTiles);
    if (distTiles < 0.2 || distTiles > maxRangeTiles) return;
    const tx = dxTiles * TILE_WORLD_SCALE;
    const tz = dyTiles * TILE_WORLD_SCALE;
    const ty = sampleTerrainHeight(world, gx, gy) + worldHeightOffset - eyeY;
    const along = tx * dirX + ty * dirY + tz * dirZ;
    if (along <= 0.5) return;
    const px = tx - along * dirX;
    const py = ty - along * dirY;
    const pz = tz - along * dirZ;
    const perpSq = px * px + py * py + pz * pz;
    if (perpSq > hitRadiusMeters * hitRadiusMeters) return;
    const score = along + Math.sqrt(perpSq) * 2;
    if (score < bestScore) {
      bestScore = score;
      bestTarget = buildTarget(distTiles);
    }
  };

  for (const agent of world.agents) {
    if (agent.id === possessedId) continue;
    consider(agent.x + 0.5, agent.y + 0.5, 1.35, 2.2, 16, (dist) => ({
      kind: "agent",
      id: agent.id,
      title: `${agent.name} (${agent.id})`,
      subtitle: `${agent.mode.toUpperCase()} · ${Math.round(agent.energy * 100)}% ENERGY`,
      detail: `${agent.directive.goal.toUpperCase()} ${agent.directive.targetMaterial.toUpperCase()} · PRESS [V] TO BODY-HOP`,
      distanceTiles: dist,
    }));
  }

  for (const artifact of world.artifacts) {
    consider(artifact.x + 0.5, artifact.y + 0.5, 2.2, 2.6, 18, (dist) => ({
      kind: "artifact",
      id: artifact.id,
      title: artifact.name,
      subtitle: `${artifact.material.toUpperCase()} · GEN ${artifact.generation} · ${Math.round(artifact.health * 100)}% HP`,
      detail: `${artifact.controller.action.toUpperCase()} · BY ${artifact.creatorId} · ${artifact.validated ? "VALIDATED" : "PROVISIONAL"}${dist <= 2.3 ? " · [Q] INSPECT · [R] REPAIR" : ""}`,
      distanceTiles: dist,
    }));
  }

  for (const station of world.stations) {
    consider(station.x + 0.5, station.y + 0.5, 4.5, 4.2, 26, (dist) => ({
      kind: "station",
      id: station.id,
      title: `${station.kind.toUpperCase()} STATION`,
      subtitle: `PROCESSING MONOLITH (${station.x}, ${station.y})`,
      detail:
        dist <= 4.5 ? "IN BUILD RANGE · PRESS [B] TO CONSTRUCT" : `${dist.toFixed(1)} TILES AWAY`,
      distanceTiles: dist,
    }));
  }

  if (bestTarget) return bestTarget;

  // Fallback: inspect the terrain tile a few paces ahead along the gaze vector.
  const lookAheadTiles = Math.max(1.2, Math.min(8, 3.2 / Math.max(0.25, -dirY + 0.35)));
  const gx = wrapCoord(pose.x - sinY * lookAheadTiles, WORLD_WIDTH);
  const gy = wrapCoord(pose.y - cosY * lookAheadTiles, WORLD_HEIGHT);
  const tile = tileAtWrapped(world, gx, gy);
  return {
    kind: "tile",
    id: `${Math.floor(gx)},${Math.floor(gy)}`,
    title: `${tile.terrain.toUpperCase()} SECTOR`,
    subtitle: `TILE (${Math.floor(gx)}, ${Math.floor(gy)})`,
    detail: `RICHNESS ${Math.round(tile.richness * 100)}% · MOISTURE ${Math.round(tile.moisture * 100)}% · CONTAM ${Math.round(tile.contamination * 100)}%`,
    distanceTiles: lookAheadTiles,
  };
}

/**
 * Pure controller bridging live authoritative snapshots and an optional forked
 * local sandbox simulation for Dungeon Keeper bot possession.
 */
export class PossessionSandboxController {
  private _mode: PossessionMode = "spectate";
  private _possessedId: string;
  private _liveSnapshot: PublicWorldSnapshot;
  private _sandboxWorld: WorldState | null = null;
  private _sandboxSnapshot: PublicWorldSnapshot | null = null;
  private _pose: IPossessedPose;
  private _lastOutcome: IManualActionOutcome | null = null;
  private _sandboxTickAccum = 0;

  /** Create a possession session starting in live spectate mode on `agentId`. */
  constructor(initialSnapshot: PublicWorldSnapshot, agentId: string) {
    this._liveSnapshot = initialSnapshot;
    this._possessedId = agentId;
    const agent = this._findAgent(initialSnapshot, agentId);
    this._pose = {
      x: (agent?.x ?? WORLD_WIDTH / 2) + 0.5,
      y: (agent?.y ?? WORLD_HEIGHT / 2) + 0.5,
      altitude: 0,
      vy: 0,
      yaw: 0,
      pitch: -0.08,
      speed: 0,
    };
  }

  get mode(): PossessionMode {
    return this._mode;
  }

  get possessedId(): string {
    return this._possessedId;
  }

  get pose(): IPossessedPose {
    return this._pose;
  }

  /** Active snapshot being rendered (live authoritative or local sandbox fork). */
  get activeSnapshot(): PublicWorldSnapshot {
    if (this._mode === "sandbox" && this._sandboxSnapshot) return this._sandboxSnapshot;
    return this._liveSnapshot;
  }

  /** Receive a fresh live authoritative snapshot from `WorldClient`. */
  updateLiveSnapshot(snapshot: PublicWorldSnapshot): void {
    this._liveSnapshot = snapshot;
  }

  /** Switch possession to a different bot (keeps current mode). */
  switchAgent(agentId: string): boolean {
    const active = this.activeSnapshot;
    const next = active.agents.find((candidate) => candidate.id === agentId);
    if (!next) return false;
    this._possessedId = next.id;
    this._pose.x = next.x + 0.5;
    this._pose.y = next.y + 0.5;
    this._pose.altitude = 0;
    this._pose.vy = 0;
    this._lastOutcome = {
      ok: true,
      kind: "scan",
      message: `Possessed ${next.name} (${next.id}) at (${next.x}, ${next.y}).`,
    };
    return true;
  }

  /** Cycle to the next (`+1`) or previous (`-1`) bot in roster order. */
  cycleAgent(delta: 1 | -1): string {
    const agents = this.activeSnapshot.agents;
    if (!agents.length) return this._possessedId;
    const currentIndex = agents.findIndex((candidate) => candidate.id === this._possessedId);
    const nextIndex = (Math.max(0, currentIndex) + delta + agents.length) % agents.length;
    const next = agents[nextIndex]!;
    this.switchAgent(next.id);
    return next.id;
  }

  /** Fork the live snapshot into an independent local sandbox world under player control. */
  enterSandbox(): void {
    if (this._mode === "sandbox" && this._sandboxWorld) return;
    this._sandboxWorld = hydrateWorldFromSnapshot(this._liveSnapshot);
    this._sandboxSnapshot = publicSnapshot(
      this._sandboxWorld,
      false,
      "local-sandbox",
      this._liveSnapshot.engine.nullclawPolicy,
    );
    this._mode = "sandbox";
    this._sandboxTickAccum = 0;
    const agent = this._findAgent(this._sandboxSnapshot, this._possessedId);
    if (agent) {
      this._pose.x = agent.x + 0.5;
      this._pose.y = agent.y + 0.5;
    }
    this._lastOutcome = {
      ok: true,
      kind: "scan",
      message: `Forked local sandbox at T${this._sandboxWorld.tick.toLocaleString()} — you are piloting ${agent?.name ?? this._possessedId}. Live world untouched.`,
    };
  }

  /** Discard the local sandbox fork and return to live authoritative spectating. */
  returnToLive(): void {
    this._mode = "spectate";
    this._sandboxWorld = null;
    this._sandboxSnapshot = null;
    const agent = this._findAgent(this._liveSnapshot, this._possessedId);
    if (agent) {
      this._pose.x = agent.x + 0.5;
      this._pose.y = agent.y + 0.5;
      this._pose.altitude = 0;
      this._pose.vy = 0;
    }
    this._lastOutcome = {
      ok: true,
      kind: "scan",
      message: `Returned to live authoritative feed (T${this._liveSnapshot.tick.toLocaleString()}).`,
    };
  }

  /** Trigger a real deterministic simulator action (auto-forks into sandbox if spectating). */
  triggerAction(
    kind: ManualActionKind,
    options: { speech?: string; controllerAction?: ControllerAction } = {},
  ): IManualActionOutcome {
    if (kind !== "scan" && this._mode !== "sandbox") {
      this.enterSandbox();
    }
    if (this._mode === "sandbox" && this._sandboxWorld) {
      movePossessedAgent(this._sandboxWorld, this._possessedId, this._pose.x, this._pose.y);
      const outcome = executeManualAction(this._sandboxWorld, this._possessedId, kind, options);
      this._sandboxSnapshot = publicSnapshot(
        this._sandboxWorld,
        false,
        "local-sandbox",
        this._liveSnapshot.engine.nullclawPolicy,
      );
      this._lastOutcome = outcome;
      return outcome;
    }
    // Live spectate scan reads tile telemetry without mutating anything.
    const tile = tileAtWrapped(this._liveSnapshot, this._pose.x, this._pose.y);
    const outcome: IManualActionOutcome = {
      ok: true,
      kind: "scan",
      message: `${tile.terrain.toUpperCase()} (${Math.floor(this._pose.x)}, ${Math.floor(this._pose.y)}) · RICHNESS ${Math.round(tile.richness * 100)}% · MOISTURE ${Math.round(tile.moisture * 100)}% · CONTAM ${Math.round(tile.contamination * 100)}%`,
    };
    this._lastOutcome = outcome;
    return outcome;
  }

  /** Step pose & local sandbox clock by `dtSeconds` (called once per animation frame). */
  step(dtSeconds: number, input: IMovementInput, userLooking: boolean): IPossessionHudState {
    const dt = Math.min(0.1, Math.max(0, dtSeconds));
    const wantsMove = input.forward || input.backward || input.left || input.right || input.jump;
    if (wantsMove && this._mode === "spectate") {
      this.enterSandbox();
    }

    if (this._mode === "sandbox" && this._sandboxWorld) {
      stepPlayerMovement(this._pose, input, dt, this._sandboxWorld);
      const movedTile = movePossessedAgent(
        this._sandboxWorld,
        this._possessedId,
        this._pose.x,
        this._pose.y,
      );
      this._sandboxTickAccum += dt;
      let ticked = false;
      if (this._sandboxTickAccum >= 1) {
        const steps = Math.min(3, Math.floor(this._sandboxTickAccum));
        this._sandboxTickAccum -= steps;
        advanceWorld(this._sandboxWorld, steps, this._possessedId);
        ticked = true;
      }
      if (movedTile || ticked) {
        this._sandboxSnapshot = publicSnapshot(
          this._sandboxWorld,
          false,
          "local-sandbox",
          this._liveSnapshot.engine.nullclawPolicy,
        );
      }
    } else {
      // Smoothly ride along with the live authoritative bot's movements.
      const agent = this._findAgent(this._liveSnapshot, this._possessedId);
      if (agent) {
        const targetX = agent.x + 0.5;
        const targetY = agent.y + 0.5;
        const dx = wrappedDelta(this._pose.x, targetX, WORLD_WIDTH);
        const dy = wrappedDelta(this._pose.y, targetY, WORLD_HEIGHT);
        const dist = Math.hypot(dx, dy);
        if (dist > 6) {
          this._pose.x = targetX;
          this._pose.y = targetY;
        } else {
          const alpha = 1 - Math.exp(-dt * 4.5);
          this._pose.x = wrapCoord(this._pose.x + dx * alpha, WORLD_WIDTH);
          this._pose.y = wrapCoord(this._pose.y + dy * alpha, WORLD_HEIGHT);
          this._pose.speed = dist * 2;
          // Gently align gaze toward the bot's travel direction when the user isn't steering look.
          if (!userLooking && dist > 0.08) {
            const targetYaw = Math.atan2(-dx, -dy);
            let yawDiff = ((targetYaw - this._pose.yaw + Math.PI * 3) % (Math.PI * 2)) - Math.PI;
            this._pose.yaw += yawDiff * Math.min(1, dt * 3);
          }
        }
      }
      this._pose.altitude = 0;
      this._pose.vy = 0;
    }

    const active = this.activeSnapshot;
    const agent = this._findAgent(active, this._possessedId) ?? active.agents[0]!;
    const tile = tileAtWrapped(active, this._pose.x, this._pose.y);
    const nearbySpeech = agent.heardMessages
      .slice(-3)
      .reverse()
      .map((msg) => {
        const speaker = active.agents.find((candidate) => candidate.id === msg.fromId);
        return {
          fromId: msg.fromId,
          fromName: speaker?.name ?? msg.fromId,
          text: msg.text,
          tick: msg.tick,
        };
      });

    return {
      mode: this._mode,
      tick: active.tick,
      agent,
      tile,
      pose: { ...this._pose },
      compassDeg: yawToCompassDeg(this._pose.yaw),
      beacons: computeCompassBeacons(active, this._pose),
      scanTarget: scanLookTarget(active, this._pose, this._possessedId),
      nearbySpeech,
      lastOutcome: this._lastOutcome,
    };
  }

  private _findAgent(snapshot: PublicWorldSnapshot, id: string): Agent | undefined {
    return snapshot.agents.find((candidate) => candidate.id === id) ?? snapshot.agents[0];
  }
}
