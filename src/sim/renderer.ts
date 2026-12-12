import p5 from "p5/core";
import accessibility from "p5/accessibility";
import color from "p5/color";
import events from "p5/events";
import image from "p5/image";
import math from "p5/math";
import shape from "p5/shape";
import typography from "p5/type";
import utilities from "p5/utilities";
import { generateBotAppearance, type BotAppearance } from "./bot-appearance";
import {
  clampOverlayAnchor,
  easeToward,
  fitOverlayText,
  glideResponseMs,
  normalizeSettled,
  wrappedTarget,
} from "./motion";
import { decodeOccupancyHeat, OCCUPANCY_LEVELS, OCCUPANCY_MODES } from "./occupancy";
import { findArtifactLineagePairs, selectedAgentTetherTarget } from "./qol-helpers";
import { currentMsPerTick } from "./tick-age";
import type {
  Agent,
  Artifact,
  OccupancyHeat,
  PublicWorldSnapshot,
  Station,
  TerrainKind,
  Tile,
  Vec2,
} from "./types";
import { WORLD_HEIGHT, WORLD_WIDTH } from "./types";

// The full "p5" entry also bundles WebGL, shader tooling, DOM helpers and the Friendly Error
// System, whose per-call argument checks cost about a quarter of each frame's script time. This 2D
// sketch registers only the modules it draws with, in the order the full build registers them.
for (const register of [shape, accessibility, color, events, image, math, utilities, typography])
  register(p5);

const CELL = 16;
const MAP_WIDTH = WORLD_WIDTH * CELL;
const MAP_HEIGHT = WORLD_HEIGHT * CELL;
// Wrapped tiles around the heat field keep smoothing and blur seamless across the torus.
const HEAT_PADDING = 3;
const HEAT_BLUR = CELL * 0.35;
// The heat is soft, so it blurs at half map resolution; smoothing hides the upscale.
const HEAT_SOFT_CELL = CELL / 2;
// The faint view keeps terrain primary; the strong view mutes terrain so time spent reads first.
const heatStyles = {
  faint: { floorAlpha: 0.03, maxAlpha: 0.36, terrainMute: 0 },
  strong: { floorAlpha: 0.08, maxAlpha: 0.68, terrainMute: 0.5 },
} as const;
export type HeatView = keyof typeof heatStyles;

const palette: Record<TerrainKind, string> = {
  "deep-water": "#112f3f",
  tidal: "#2d6870",
  plain: "#b6c68a",
  fungus: "#7d9671",
  mineral: "#8d7a6c",
  cellulose: "#c4ad70",
  chitin: "#b77b66",
};

const materialColor: Record<Artifact["material"], string> = {
  water: "#7de1db",
  fungus: "#a8dc78",
  mineral: "#ffd272",
  cellulose: "#f1e09f",
  chitin: "#ff8c73",
};

const modeColor: Record<Agent["mode"], string> = {
  surveying: "#eff3cf",
  harvesting: "#7de1db",
  fabricating: "#ffd272",
  maintaining: "#a8dc78",
  forking: "#f493d1",
  crafting: "#bf93e0",
  creating: "#dbf45c",
};

const hackerNoonGlyph = {
  rain: "\uf198",
  cog: "\uf19c",
  grid: "\uf1cf",
  search: "\uf215",
  shapes: "\uf217",
  fork: "\uf1ca",
} as const;

const materialRune: Record<Artifact["material"], string> = {
  water: "≈",
  fungus: "♣",
  mineral: "◆",
  cellulose: "╫",
  chitin: "⌬",
};

const terrainRune: Partial<Record<TerrainKind, string>> = {
  tidal: materialRune.water,
  fungus: materialRune.fungus,
  mineral: materialRune.mineral,
  cellulose: materialRune.cellulose,
  chitin: materialRune.chitin,
};

interface Camera {
  x: number;
  y: number;
  zoom: number;
  targetX: number;
  targetY: number;
  lastFocusTick: number;
  manualUntil: number;
}

interface VisualAgentPosition extends Vec2 {
  targetX: number;
  targetY: number;
}

function wrappedDelta(from: number, to: number, size: number): number {
  const direct = to - from;
  if (Math.abs(direct) <= size / 2) return direct;
  return direct > 0 ? direct - size : direct + size;
}

/** Hover telemetry emitted from the 2D orbital canvas for micro-tooltips and coordinate HUD. */
export interface IWorldHoverInfo {
  tx: number;
  ty: number;
  tile: Tile;
  screenX: number;
  screenY: number;
  agent?: Agent;
  artifact?: Artifact;
  station?: Station;
}

/** Optional interaction callbacks for the 2D orbital sketch. */
export interface IWorldSketchCallbacks {
  onAgentSelect?: (agentId: string | null) => void;
  onAgentPossess?: (agentId: string) => void;
  onHoverInfo?: (info: IWorldHoverInfo | null) => void;
}

export function createWorldSketch(
  host: HTMLElement,
  initial: PublicWorldSnapshot,
  onAgentSelectOrCallbacks?: ((agentId: string | null) => void) | IWorldSketchCallbacks,
): {
  update: (snapshot: PublicWorldSnapshot) => void;
  selectAgent: (agentId: string | null) => void;
  focusPoint: (x: number, y: number, zoom?: number) => void;
  panBy: (dxPixels: number, dyPixels: number) => void;
  zoomBy: (factor: number) => void;
  resetZoom: () => void;
  setHeatView: (view: HeatView) => void;
  setShowLineage: (show: boolean) => void;
  setPaused: (paused: boolean) => void;
  remove: () => void;
} {
  const callbacks: IWorldSketchCallbacks =
    typeof onAgentSelectOrCallbacks === "function"
      ? { onAgentSelect: onAgentSelectOrCallbacks }
      : (onAgentSelectOrCallbacks ?? {});
  let world = initial;
  let glideMs = glideResponseMs(currentMsPerTick(initial.tickEpochs), 0);
  let lastTickAt: number | undefined;
  let terrainLayer: p5.Graphics | undefined;
  let mapLayer: p5.Graphics | undefined;
  let paintedHeat: string | undefined;
  let heatView: HeatView = "faint";
  let showLineage = true;
  let worldCanvas: HTMLCanvasElement | undefined;
  let selectedAgentId: string | null = null;
  let hoveredArtifactId: string | null = null;
  let focusBeacon: { x: number; y: number; untilMs: number } | null = null;
  let pointerDownPos: { x: number; y: number } | null = null;
  let dragDistance = 0;
  let lastHoverEmit = 0;
  // While a full-page view covers the map, frames keep ticking but draw nothing.
  let paused = false;
  const visualAgentPositions = new Map<string, VisualAgentPosition>();
  const camera: Camera = {
    x: MAP_WIDTH * 0.52,
    y: MAP_HEIGHT * 0.48,
    zoom: 1,
    targetX: MAP_WIDTH * 0.52,
    targetY: MAP_HEIGHT * 0.48,
    lastFocusTick: -1,
    manualUntil: 0,
  };
  syncVisualAgentTargets(initial, visualAgentPositions, true);

  const sketch = new p5((p) => {
    p.setup = () => {
      const canvas = p.createCanvas(host.clientWidth, host.clientHeight);
      canvas.parent(host);
      worldCanvas = canvas.elt as HTMLCanvasElement;
      worldCanvas.addEventListener("pointerdown", (event) => {
        pointerDownPos = { x: event.clientX, y: event.clientY };
        dragDistance = 0;
      });
      worldCanvas.addEventListener("pointermove", (event) => {
        if (pointerDownPos) {
          dragDistance = Math.max(
            dragDistance,
            Math.hypot(event.clientX - pointerDownPos.x, event.clientY - pointerDownPos.y),
          );
        }
        const now = performance.now();
        if (paused || now - lastHoverEmit < 45) return;
        lastHoverEmit = now;
        const bounds = worldCanvas?.getBoundingClientRect();
        if (!bounds) return;
        const screenX = (event.clientX - bounds.left) * (p.width / bounds.width);
        const screenY = (event.clientY - bounds.top) * (p.height / bounds.height);
        const info = probeWorldPoint(
          world,
          camera,
          visualAgentPositions,
          screenX,
          screenY,
          p.width,
          p.height,
          event.clientX,
          event.clientY,
        );
        hoveredArtifactId = info?.artifact?.id ?? null;
        if (worldCanvas) {
          worldCanvas.style.cursor =
            info?.agent || info?.artifact || info?.station ? "pointer" : "grab";
        }
        callbacks.onHoverInfo?.(info);
      });
      worldCanvas.addEventListener("pointerleave", () => {
        pointerDownPos = null;
        hoveredArtifactId = null;
        callbacks.onHoverInfo?.(null);
      });
      worldCanvas.addEventListener("click", (event) => {
        const dragged = dragDistance > 5;
        pointerDownPos = null;
        dragDistance = 0;
        if (dragged) return;
        const bounds = worldCanvas?.getBoundingClientRect();
        if (!bounds) return;
        const screenX = (event.clientX - bounds.left) * (p.width / bounds.width);
        const screenY = (event.clientY - bounds.top) * (p.height / bounds.height);
        const agent = hitTestAgent(
          world,
          camera,
          visualAgentPositions,
          screenX,
          screenY,
          p.width,
          p.height,
        );
        if (agent) {
          selectedAgentId = agent.id;
          callbacks.onAgentSelect?.(selectedAgentId);
          return;
        }
        const artifact = hitTestArtifact(world, camera, screenX, screenY, p.width, p.height);
        if (artifact) {
          focusBeacon = { x: artifact.x, y: artifact.y, untilMs: p.millis() + 3_200 };
          camera.targetX += wrappedDelta(camera.targetX, artifact.x * CELL + CELL / 2, MAP_WIDTH);
          camera.targetY += wrappedDelta(camera.targetY, artifact.y * CELL + CELL / 2, MAP_HEIGHT);
          camera.manualUntil = p.millis() + 8_000;
          return;
        }
        selectedAgentId = null;
        callbacks.onAgentSelect?.(null);
      });
      worldCanvas.addEventListener("dblclick", (event) => {
        const bounds = worldCanvas?.getBoundingClientRect();
        if (!bounds) return;
        const screenX = (event.clientX - bounds.left) * (p.width / bounds.width);
        const screenY = (event.clientY - bounds.top) * (p.height / bounds.height);
        const agent = hitTestAgent(
          world,
          camera,
          visualAgentPositions,
          screenX,
          screenY,
          p.width,
          p.height,
        );
        if (agent) {
          selectedAgentId = agent.id;
          callbacks.onAgentSelect?.(agent.id);
          callbacks.onAgentPossess?.(agent.id);
        }
      });
      p.pixelDensity(Math.min(2, window.devicePixelRatio || 1));
      void p.noSmooth();
      terrainLayer = buildTerrainLayer(p, world.terrain, world.seed);
      mapLayer = p.createGraphics(MAP_WIDTH, MAP_HEIGHT);
      mapLayer.pixelDensity(1);
      paintMapLayer(mapLayer, terrainLayer, world.heat, heatView);
      paintedHeat = world.heat.tiles;
    };

    p.windowResized = () => {
      p.resizeCanvas(host.clientWidth, host.clientHeight);
    };

    p.draw = () => {
      if (!terrainLayer || paused) return;
      p.background("#101e20");
      advanceVisualAgents(visualAgentPositions, p.deltaTime, glideMs);
      updateCamera(p, world, camera, selectedAgentId, visualAgentPositions);
      p.push();
      p.translate(p.width / 2, p.height / 2);
      p.scale(camera.zoom);
      p.translate(-camera.x, -camera.y);
      drawInfiniteMap(p, mapLayer ?? terrainLayer, camera);
      drawWorldEntities(
        p,
        world,
        camera,
        selectedAgentId,
        visualAgentPositions,
        showLineage,
        hoveredArtifactId,
        focusBeacon,
      );
      p.pop();
      drawAtmosphere(p);
    };

    p.mouseDragged = () => {
      if (paused) return;
      camera.x -= p.movedX / camera.zoom;
      camera.y -= p.movedY / camera.zoom;
      camera.targetX = camera.x;
      camera.targetY = camera.y;
      camera.manualUntil = p.millis() + 8_000;
    };

    p.mouseWheel = (event) => {
      // p5 installs this callback on the window. Only consume wheel input
      // that actually targets the world canvas; overlays such as About must
      // retain their native scrolling behavior.
      if (paused || event?.target !== worldCanvas) return true;
      const bounds = worldCanvas?.getBoundingClientRect();
      const oldZoom = camera.zoom;
      const scale = (event?.deltaY ?? 0) > 0 ? 0.91 : 1.1;
      const newZoom = p.constrain(oldZoom * scale, 0.58, 2.15);
      // Cursor-anchored zoom keeps the hovered planet point stationary under the pointer.
      if (bounds && newZoom !== oldZoom) {
        const mouseEvent = event as unknown as WheelEvent;
        const offsetX = (mouseEvent.clientX - bounds.left) * (p.width / bounds.width) - p.width / 2;
        const offsetY =
          (mouseEvent.clientY - bounds.top) * (p.height / bounds.height) - p.height / 2;
        const shiftFactor = 1 / oldZoom - 1 / newZoom;
        camera.x += offsetX * shiftFactor;
        camera.y += offsetY * shiftFactor;
        camera.targetX = camera.x;
        camera.targetY = camera.y;
      }
      camera.zoom = newZoom;
      camera.manualUntil = p.millis() + 8_000;
      return false;
    };
  }, host);

  return {
    update(snapshot) {
      if (snapshot.seed !== world.seed || snapshot.terrain.length !== world.terrain.length) {
        terrainLayer?.remove();
        terrainLayer = buildTerrainLayer(sketch, snapshot.terrain, snapshot.seed);
        paintedHeat = undefined;
      }
      // Heat changes only when a log-scaled tile level moves, so most snapshots skip the repaint.
      if (mapLayer && terrainLayer && snapshot.heat.tiles !== paintedHeat) {
        paintMapLayer(mapLayer, terrainLayer, snapshot.heat, heatView);
        paintedHeat = snapshot.heat.tiles;
      }
      if (snapshot.tick !== world.tick) {
        const now = performance.now();
        const gap = snapshot.tick > world.tick && lastTickAt !== undefined ? now - lastTickAt : 0;
        glideMs = glideResponseMs(currentMsPerTick(snapshot.tickEpochs), gap);
        lastTickAt = now;
      }
      syncVisualAgentTargets(snapshot, visualAgentPositions);
      world = snapshot;
    },
    selectAgent(agentId) {
      selectedAgentId = agentId;
    },
    focusPoint(x, y, zoom) {
      camera.targetX += wrappedDelta(camera.targetX, x * CELL + CELL / 2, MAP_WIDTH);
      camera.targetY += wrappedDelta(camera.targetY, y * CELL + CELL / 2, MAP_HEIGHT);
      if (zoom !== undefined) camera.zoom = Math.max(0.58, Math.min(2.15, zoom));
      camera.manualUntil = sketch.millis() + 10_000;
      focusBeacon = { x, y, untilMs: sketch.millis() + 3_500 };
    },
    panBy(dxPixels, dyPixels) {
      camera.targetX += dxPixels / camera.zoom;
      camera.targetY += dyPixels / camera.zoom;
      camera.manualUntil = sketch.millis() + 8_000;
    },
    zoomBy(factor) {
      camera.zoom = Math.max(0.58, Math.min(2.15, camera.zoom * factor));
      camera.manualUntil = sketch.millis() + 8_000;
    },
    resetZoom() {
      camera.zoom = 1;
      camera.manualUntil = sketch.millis() + 8_000;
    },
    setHeatView(view) {
      if (view === heatView) return;
      heatView = view;
      if (mapLayer && terrainLayer) paintMapLayer(mapLayer, terrainLayer, world.heat, heatView);
    },
    setShowLineage(show) {
      showLineage = show;
    },
    setPaused(next) {
      paused = next;
    },
    remove() {
      terrainLayer?.remove();
      mapLayer?.remove();
      sketch.remove();
    },
  };
}

function hitTestAgent(
  world: PublicWorldSnapshot,
  camera: Camera,
  visualAgentPositions: ReadonlyMap<string, VisualAgentPosition>,
  screenX: number,
  screenY: number,
  viewportWidth: number,
  viewportHeight: number,
): Agent | undefined {
  const worldX = camera.x + (screenX - viewportWidth / 2) / camera.zoom;
  const worldY = camera.y + (screenY - viewportHeight / 2) / camera.zoom;
  const normalizedX = ((worldX % MAP_WIDTH) + MAP_WIDTH) % MAP_WIDTH;
  const normalizedY = ((worldY % MAP_HEIGHT) + MAP_HEIGHT) % MAP_HEIGHT;
  const hitRadius = 18 / camera.zoom;
  let closest: { agent: Agent; distance: number } | undefined;
  for (const agent of world.agents) {
    const visual = visualAgentPositions.get(agent.id) ?? agent;
    const x = (((visual.x % WORLD_WIDTH) + WORLD_WIDTH) % WORLD_WIDTH) * CELL + CELL / 2;
    const y = (((visual.y % WORLD_HEIGHT) + WORLD_HEIGHT) % WORLD_HEIGHT) * CELL + CELL / 2;
    const dx = wrappedDelta(normalizedX, x, MAP_WIDTH);
    const dy = wrappedDelta(normalizedY, y, MAP_HEIGHT);
    const distance = Math.hypot(dx, dy);
    if (distance <= hitRadius && (!closest || distance < closest.distance))
      closest = { agent, distance };
  }
  return closest?.agent;
}

function hitTestArtifact(
  world: PublicWorldSnapshot,
  camera: Camera,
  screenX: number,
  screenY: number,
  viewportWidth: number,
  viewportHeight: number,
): Artifact | undefined {
  const worldX = camera.x + (screenX - viewportWidth / 2) / camera.zoom;
  const worldY = camera.y + (screenY - viewportHeight / 2) / camera.zoom;
  const normalizedX = ((worldX % MAP_WIDTH) + MAP_WIDTH) % MAP_WIDTH;
  const normalizedY = ((worldY % MAP_HEIGHT) + MAP_HEIGHT) % MAP_HEIGHT;
  const hitRadius = 15 / camera.zoom;
  let closest: { artifact: Artifact; distance: number } | undefined;
  for (const artifact of world.artifacts) {
    const x = artifact.x * CELL + CELL / 2;
    const y = artifact.y * CELL + CELL / 2;
    const distance = Math.hypot(
      wrappedDelta(normalizedX, x, MAP_WIDTH),
      wrappedDelta(normalizedY, y, MAP_HEIGHT),
    );
    if (distance <= hitRadius && (!closest || distance < closest.distance))
      closest = { artifact, distance };
  }
  return closest?.artifact;
}

function hitTestStation(
  world: PublicWorldSnapshot,
  camera: Camera,
  screenX: number,
  screenY: number,
  viewportWidth: number,
  viewportHeight: number,
): Station | undefined {
  const worldX = camera.x + (screenX - viewportWidth / 2) / camera.zoom;
  const worldY = camera.y + (screenY - viewportHeight / 2) / camera.zoom;
  const normalizedX = ((worldX % MAP_WIDTH) + MAP_WIDTH) % MAP_WIDTH;
  const normalizedY = ((worldY % MAP_HEIGHT) + MAP_HEIGHT) % MAP_HEIGHT;
  const hitRadius = 15 / camera.zoom;
  for (const station of world.stations) {
    const x = station.x * CELL + CELL / 2;
    const y = station.y * CELL + CELL / 2;
    const distance = Math.hypot(
      wrappedDelta(normalizedX, x, MAP_WIDTH),
      wrappedDelta(normalizedY, y, MAP_HEIGHT),
    );
    if (distance <= hitRadius) return station;
  }
  return undefined;
}

function probeWorldPoint(
  world: PublicWorldSnapshot,
  camera: Camera,
  visualAgentPositions: ReadonlyMap<string, VisualAgentPosition>,
  screenX: number,
  screenY: number,
  viewportWidth: number,
  viewportHeight: number,
  clientX: number,
  clientY: number,
): IWorldHoverInfo | null {
  const worldX = camera.x + (screenX - viewportWidth / 2) / camera.zoom;
  const worldY = camera.y + (screenY - viewportHeight / 2) / camera.zoom;
  const normalizedX = ((worldX % MAP_WIDTH) + MAP_WIDTH) % MAP_WIDTH;
  const normalizedY = ((worldY % MAP_HEIGHT) + MAP_HEIGHT) % MAP_HEIGHT;
  const tx = Math.floor(normalizedX / CELL) % WORLD_WIDTH;
  const ty = Math.floor(normalizedY / CELL) % WORLD_HEIGHT;
  const tile = world.terrain[ty * WORLD_WIDTH + tx];
  if (!tile) return null;
  const agent = hitTestAgent(
    world,
    camera,
    visualAgentPositions,
    screenX,
    screenY,
    viewportWidth,
    viewportHeight,
  );
  const artifact = agent
    ? undefined
    : hitTestArtifact(world, camera, screenX, screenY, viewportWidth, viewportHeight);
  const station =
    agent || artifact
      ? undefined
      : hitTestStation(world, camera, screenX, screenY, viewportWidth, viewportHeight);
  return {
    tx,
    ty,
    tile,
    screenX: clientX,
    screenY: clientY,
    ...(agent ? { agent } : {}),
    ...(artifact ? { artifact } : {}),
    ...(station ? { station } : {}),
  };
}

function syncVisualAgentTargets(
  world: PublicWorldSnapshot,
  positions: Map<string, VisualAgentPosition>,
  snap = false,
): void {
  const liveIds = new Set<string>();
  for (const agent of world.agents) {
    liveIds.add(agent.id);
    const current = positions.get(agent.id);
    if (!current || snap) {
      positions.set(agent.id, {
        x: agent.x,
        y: agent.y,
        targetX: agent.x,
        targetY: agent.y,
      });
      continue;
    }
    current.targetX = wrappedTarget(current.x, agent.x, WORLD_WIDTH);
    current.targetY = wrappedTarget(current.y, agent.y, WORLD_HEIGHT);
  }
  for (const id of positions.keys()) if (!liveIds.has(id)) positions.delete(id);
}

function advanceVisualAgents(
  positions: Map<string, VisualAgentPosition>,
  elapsedMs: number,
  responseMs: number,
): void {
  for (const position of positions.values()) {
    position.x = easeToward(position.x, position.targetX, elapsedMs, responseMs);
    position.y = easeToward(position.y, position.targetY, elapsedMs, responseMs);
    [position.x, position.targetX] = normalizeSettled(position.x, position.targetX, WORLD_WIDTH);
    [position.y, position.targetY] = normalizeSettled(position.y, position.targetY, WORLD_HEIGHT);
  }
}

function buildTerrainLayer(p: p5, terrain: Tile[], seed: number): p5.Graphics {
  const layer = p.createGraphics(MAP_WIDTH, MAP_HEIGHT);
  layer.pixelDensity(1);
  void layer.noSmooth();
  layer.background("#173739");
  for (let y = 0; y < WORLD_HEIGHT; y += 1) {
    for (let x = 0; x < WORLD_WIDTH; x += 1) {
      const tile = terrain[y * WORLD_WIDTH + x];
      if (!tile) continue;
      layer.noStroke();
      layer.fill(palette[tile.terrain]);
      layer.rect(x * CELL, y * CELL, CELL + 1, CELL + 1);
      const light = Math.floor(tile.richness * 42);
      layer.fill(255, 246, 207, light);
      layer.rect(x * CELL + ((x * 7 + y * 3 + seed) % 11), y * CELL + ((x * 3 + y * 5) % 11), 2, 2);
      if (tile.terrain === "deep-water" || tile.terrain === "tidal") {
        layer.fill(163, 239, 226, tile.terrain === "tidal" ? 34 : 18);
        layer.rect(x * CELL + ((x + y) % 5), y * CELL + 7, 8, 1);
      }
      const rune = terrainRune[tile.terrain];
      if (rune && tile.richness > 0.58 && (x * 17 + y * 23 + seed) % 13 === 0) {
        layer.fill(12, 27, 29, 115);
        layer.textFont("monospace");
        layer.textAlign(layer.CENTER, layer.CENTER);
        layer.textSize(7);
        layer.text(rune, x * CELL + CELL / 2, y * CELL + CELL / 2 + 1);
      }
    }
  }

  layer.noStroke();
  const blobs = [
    ["#e9d277", 0.21, 0.32, 0.24],
    ["#74b89a", 0.66, 0.24, 0.3],
    ["#d26c62", 0.78, 0.72, 0.25],
    ["#7691c4", 0.34, 0.78, 0.28],
  ] as const;
  for (const [color, cx, cy, radius] of blobs) {
    for (let ring = 8; ring >= 1; ring -= 1) {
      const size = radius * MAP_WIDTH * (ring / 8);
      layer.fill(
        `${color}${Math.floor(7 + ring * 2)
          .toString(16)
          .padStart(2, "0")}`,
      );
      layer.ellipse(cx * MAP_WIDTH, cy * MAP_HEIGHT, size, size * 0.72);
    }
  }

  layer.stroke(12, 27, 29, 18);
  layer.strokeWeight(1);
  for (let y = 0; y < MAP_HEIGHT; y += CELL * 3) layer.line(0, y, MAP_WIDTH, y);
  for (let x = 0; x < MAP_WIDTH; x += CELL * 3) layer.line(x, 0, x, MAP_HEIGHT);

  layer.noStroke();
  for (let index = 0; index < 9_000; index += 1) {
    const x = (index * 71 + seed * 13) % MAP_WIDTH;
    const y = (index * 43 + seed * 19) % MAP_HEIGHT;
    const dark = (index * 17) % 3 === 0;
    layer.fill(dark ? 12 : 255, dark ? 24 : 245, dark ? 26 : 215, 10 + (index % 13));
    layer.rect(x, y, 1, 1);
  }
  return layer;
}

const heatStops = [
  [0, [42, 16, 82]],
  [0.4, [138, 42, 122]],
  [0.7, [232, 85, 63]],
  [1, [255, 209, 102]],
] as const;

/** Colors for the strong-view legend: the time-spent ramp and the per-activity tints. */
export const heatLegend = {
  ramp: `linear-gradient(90deg, ${heatStops
    .map(([stop, [red, green, blue]]) => `rgb(${red} ${green} ${blue}) ${stop * 100}%`)
    .join(", ")})`,
  activities: OCCUPANCY_MODES.filter((mode) => mode !== "surveying").map((mode) => ({
    mode,
    color: modeColor[mode],
  })),
};

function heatRamp(level: number): [number, number, number] {
  for (let index = 1; index < heatStops.length; index += 1) {
    const [end, to] = heatStops[index]!;
    if (level > end) continue;
    const [start, from] = heatStops[index - 1]!;
    const t = (level - start) / (end - start);
    return [0, 1, 2].map((channel) =>
      Math.round(from[channel]! + (to[channel]! - from[channel]!) * t),
    ) as [number, number, number];
  }
  return [255, 209, 102];
}

function hexRgb(hex: string): [number, number, number] {
  const value = Number.parseInt(hex.slice(1), 16);
  return [(value >> 16) & 255, (value >> 8) & 255, value & 255];
}

/** One pixel per tile, tinted by the dominant activity, alpha from log-scaled agent-ticks. */
function buildHeatField(heat: OccupancyHeat, view: HeatView): HTMLCanvasElement {
  const { floorAlpha, maxAlpha } = heatStyles[view];
  const { intensity, dominantMode } = decodeOccupancyHeat(heat);
  const width = WORLD_WIDTH + HEAT_PADDING * 2;
  const height = WORLD_HEIGHT + HEAT_PADDING * 2;
  const field = document.createElement("canvas");
  field.width = width;
  field.height = height;
  const context = field.getContext("2d");
  if (!context) return field;
  const image = context.createImageData(width, height);
  const colors = OCCUPANCY_MODES.map((mode) => hexRgb(modeColor[mode]));
  for (let y = 0; y < height; y += 1) {
    const row = (((y - HEAT_PADDING) % WORLD_HEIGHT) + WORLD_HEIGHT) % WORLD_HEIGHT;
    for (let x = 0; x < width; x += 1) {
      const column = (((x - HEAT_PADDING) % WORLD_WIDTH) + WORLD_WIDTH) % WORLD_WIDTH;
      const tile = row * WORLD_WIDTH + column;
      const level = intensity[tile] ?? 0;
      if (!level) continue;
      // Ordinary wandering keeps a whisper of tint; busier tiles climb the ramp and the alpha.
      const heat = (level * OCCUPANCY_LEVELS - 1) / (OCCUPANCY_LEVELS - 1);
      // Surveying dominates almost every tile, so it takes the heat ramp; other work shows its color.
      const mode = dominantMode[tile] ?? 0;
      const [red, green, blue] =
        OCCUPANCY_MODES[mode] === "surveying" ? heatRamp(heat) : colors[mode]!;
      const offset = (y * width + x) * 4;
      image.data[offset] = red;
      image.data[offset + 1] = green;
      image.data[offset + 2] = blue;
      image.data[offset + 3] = Math.round(
        255 * (floorAlpha + (maxAlpha - floorAlpha) * heat ** 1.3),
      );
    }
  }
  context.putImageData(image, 0, 0);
  return field;
}

/** Composites terrain and the soft heat field once per heat or view change; frames stay one blit. */
function paintMapLayer(
  layer: p5.Graphics,
  terrain: p5.Graphics,
  heat: OccupancyHeat,
  view: HeatView,
): void {
  layer.clear();
  layer.image(terrain, 0, 0);
  const field = buildHeatField(heat, view);
  const context = layer.drawingContext as CanvasRenderingContext2D;
  context.save();
  const { terrainMute } = heatStyles[view];
  if (terrainMute) {
    context.fillStyle = `rgba(16, 30, 32, ${terrainMute})`;
    context.fillRect(0, 0, MAP_WIDTH, MAP_HEIGHT);
  }
  // Canvas blur clips at the target's edges, so blur the padded field in its own buffer and copy
  // only the wrapped interior; adjacent map copies then meet without a thinner seam.
  const soft = document.createElement("canvas");
  soft.width = field.width * HEAT_SOFT_CELL;
  soft.height = field.height * HEAT_SOFT_CELL;
  const softContext = soft.getContext("2d");
  if (softContext) {
    softContext.imageSmoothingEnabled = true;
    softContext.imageSmoothingQuality = "high";
    softContext.filter = `blur(${(HEAT_BLUR * HEAT_SOFT_CELL) / CELL}px)`;
    softContext.drawImage(field, 0, 0, soft.width, soft.height);
    context.imageSmoothingEnabled = true;
    context.imageSmoothingQuality = "high";
    context.drawImage(
      soft,
      HEAT_PADDING * HEAT_SOFT_CELL,
      HEAT_PADDING * HEAT_SOFT_CELL,
      WORLD_WIDTH * HEAT_SOFT_CELL,
      WORLD_HEIGHT * HEAT_SOFT_CELL,
      0,
      0,
      MAP_WIDTH,
      MAP_HEIGHT,
    );
  }
  context.restore();
}

function updateCamera(
  p: p5,
  world: PublicWorldSnapshot,
  camera: Camera,
  selectedAgentId: string | null,
  visualAgentPositions: ReadonlyMap<string, VisualAgentPosition>,
): void {
  const selectedAgent = selectedAgentId
    ? world.agents.find((agent) => agent.id === selectedAgentId)
    : undefined;
  if (selectedAgent) {
    const position = visualAgentPositions.get(selectedAgent.id) ?? selectedAgent;
    camera.targetX += wrappedDelta(camera.targetX, position.x * CELL + CELL / 2, MAP_WIDTH);
    camera.targetY += wrappedDelta(camera.targetY, position.y * CELL + CELL / 2, MAP_HEIGHT);
  } else {
    const focusEvent = world.events[0];
    if (focusEvent && focusEvent.tick !== camera.lastFocusTick && p.millis() > camera.manualUntil) {
      camera.targetX += wrappedDelta(camera.targetX, focusEvent.x * CELL + CELL / 2, MAP_WIDTH);
      camera.targetY += wrappedDelta(camera.targetY, focusEvent.y * CELL + CELL / 2, MAP_HEIGHT);
      camera.lastFocusTick = focusEvent.tick;
    }
  }
  if (!selectedAgent && p.millis() > camera.manualUntil) {
    camera.targetX += Math.sin(p.frameCount * 0.0017) * 0.08;
    camera.targetY += Math.cos(p.frameCount * 0.0013) * 0.07;
  }
  camera.x += (camera.targetX - camera.x) * 0.018;
  camera.y += (camera.targetY - camera.y) * 0.018;
}

function drawInfiniteMap(p: p5, layer: p5.Graphics, camera: Camera): void {
  const viewWidth = p.width / camera.zoom;
  const viewHeight = p.height / camera.zoom;
  // Blit only the map copies that overlap the view (plus a pixel of slack); the canvas clips the rest.
  const startX = Math.floor((camera.x - viewWidth / 2 - 1) / MAP_WIDTH);
  const endX = Math.floor((camera.x + viewWidth / 2 + 1) / MAP_WIDTH);
  const startY = Math.floor((camera.y - viewHeight / 2 - 1) / MAP_HEIGHT);
  const endY = Math.floor((camera.y + viewHeight / 2 + 1) / MAP_HEIGHT);
  for (let tileY = startY; tileY <= endY; tileY += 1) {
    for (let tileX = startX; tileX <= endX; tileX += 1) {
      p.image(layer, tileX * MAP_WIDTH, tileY * MAP_HEIGHT);
    }
  }
}

/**
 * Draws each wrapped copy of a point that can reach the view. `margin` is how far, in world
 * pixels, the drawing extends past its anchor; copies farther than that outside the view are
 * skipped. Without a margin, copies within a whole viewport of the camera draw, which edge-clamped
 * overlays rely on.
 */
function visibleCopies(
  p: p5,
  point: Vec2,
  camera: Camera,
  draw: (x: number, y: number) => void,
  margin?: number,
): void {
  const baseX = point.x * CELL + CELL / 2;
  const baseY = point.y * CELL + CELL / 2;
  const centerTileX = Math.round((camera.x - baseX) / MAP_WIDTH);
  const centerTileY = Math.round((camera.y - baseY) / MAP_HEIGHT);
  const reachX = margin === undefined ? p.width / camera.zoom : p.width / 2 / camera.zoom + margin;
  const reachY =
    margin === undefined ? p.height / camera.zoom : p.height / 2 / camera.zoom + margin;
  for (let oy = -1; oy <= 1; oy += 1) {
    for (let ox = -1; ox <= 1; ox += 1) {
      const x = baseX + (centerTileX + ox) * MAP_WIDTH;
      const y = baseY + (centerTileY + oy) * MAP_HEIGHT;
      if (Math.abs(x - camera.x) < reachX && Math.abs(y - camera.y) < reachY) draw(x, y);
    }
  }
}

// Farthest each entity draws from its anchor, in world pixels, with room for antialiasing.
const STATION_REACH = 16;
const ARTIFACT_REACH = 24;
const EVENT_RING_REACH = 32;
// Agent marks scale against zoom so their screen size stays fixed.
const agentReach = (zoom: number): number => 24 + 32 / zoom;

function drawWorldEntities(
  p: p5,
  world: PublicWorldSnapshot,
  camera: Camera,
  selectedAgentId: string | null,
  visualAgentPositions: ReadonlyMap<string, VisualAgentPosition>,
  showLineage: boolean,
  hoveredArtifactId: string | null,
  focusBeacon: { x: number; y: number; untilMs: number } | null,
): void {
  if (showLineage) {
    drawArtifactLineages(p, world, camera, hoveredArtifactId);
  }
  for (const station of world.stations)
    visibleCopies(p, station, camera, (x, y) => drawStation(p, station, x, y), STATION_REACH);
  for (const artifact of world.artifacts)
    visibleCopies(
      p,
      artifact,
      camera,
      (x, y) => drawArtifact(p, artifact, x, y, world.tick, artifact.id === hoveredArtifactId),
      ARTIFACT_REACH,
    );
  drawAgentTrails(p, world, camera, selectedAgentId, visualAgentPositions);
  if (selectedAgentId) {
    drawSelectedAgentTether(p, world, camera, selectedAgentId, visualAgentPositions);
  }
  for (const agent of world.agents)
    visibleCopies(
      p,
      visualAgentPositions.get(agent.id) ?? agent,
      camera,
      (x, y) => drawAgent(p, agent, x, y, agent.id === selectedAgentId, world.seed, camera.zoom),
      agentReach(camera.zoom),
    );
  drawSpeech(p, world, camera, visualAgentPositions);
  const current = world.events[0];
  if (current) {
    visibleCopies(
      p,
      current,
      camera,
      (x, y) => {
        const radius = 18 + ((p.frameCount * 0.8) % 28);
        p.noFill();
        p.stroke(255, 244, 190, Math.max(0, 120 - radius * 2));
        p.strokeWeight(1);
        p.circle(x, y, radius);
      },
      EVENT_RING_REACH,
    );
  }
  if (focusBeacon && p.millis() < focusBeacon.untilMs) {
    const remaining = (focusBeacon.untilMs - p.millis()) / 3_500;
    visibleCopies(
      p,
      focusBeacon,
      camera,
      (x, y) => {
        const radius = 12 + ((p.frameCount * 1.4) % 34);
        p.noFill();
        p.stroke(125, 225, 219, Math.round(200 * remaining));
        p.strokeWeight(1.4);
        p.circle(x, y, radius);
      },
      EVENT_RING_REACH + 16,
    );
  }
}

/** Draw subtle parent -> child artifact lineage threads across the toroidal planet. */
function drawArtifactLineages(
  p: p5,
  world: PublicWorldSnapshot,
  camera: Camera,
  hoveredArtifactId: string | null,
): void {
  const pairs = findArtifactLineagePairs(world.artifacts);
  if (!pairs.length) return;
  const ctx = p.drawingContext as CanvasRenderingContext2D;
  p.noFill();
  for (const { parent, child } of pairs) {
    const highlighted =
      hoveredArtifactId !== null &&
      (parent.id === hoveredArtifactId || child.id === hoveredArtifactId);
    const dx = wrappedDelta(parent.x, child.x, WORLD_WIDTH) * CELL;
    const dy = wrappedDelta(parent.y, child.y, WORLD_HEIGHT) * CELL;
    const span = Math.hypot(dx, dy);
    if (span < 2 || span > MAP_WIDTH * 0.45) continue;
    visibleCopies(
      p,
      parent,
      camera,
      (x, y) => {
        const cx = x + dx * 0.5 - dy * 0.14;
        const cy = y + dy * 0.5 + dx * 0.14;
        ctx.save();
        ctx.strokeStyle = highlighted ? "rgba(219, 244, 92, 0.85)" : "rgba(233, 149, 208, 0.24)";
        ctx.lineWidth = highlighted ? 1.6 : 0.85;
        ctx.setLineDash(highlighted ? [5, 3] : [3, 4]);
        ctx.beginPath();
        ctx.moveTo(x, y);
        ctx.quadraticCurveTo(cx, cy, x + dx, y + dy);
        ctx.stroke();
        ctx.restore();
      },
      Math.max(Math.abs(dx), Math.abs(dy)) + 20,
    );
  }
}

/** Draw a delicate dotted intent vector from the selected bot to its active target. */
function drawSelectedAgentTether(
  p: p5,
  world: PublicWorldSnapshot,
  camera: Camera,
  selectedAgentId: string,
  visualAgentPositions: ReadonlyMap<string, VisualAgentPosition>,
): void {
  const agent = world.agents.find((candidate) => candidate.id === selectedAgentId);
  if (!agent) return;
  const target = selectedAgentTetherTarget(world, agent);
  if (!target) return;
  const visual = visualAgentPositions.get(agent.id) ?? agent;
  const dx = wrappedDelta(visual.x, target.x, WORLD_WIDTH) * CELL;
  const dy = wrappedDelta(visual.y, target.y, WORLD_HEIGHT) * CELL;
  const ctx = p.drawingContext as CanvasRenderingContext2D;
  visibleCopies(
    p,
    visual,
    camera,
    (x, y) => {
      ctx.save();
      ctx.strokeStyle =
        target.kind === "station" ? "rgba(255, 210, 114, 0.62)" : "rgba(125, 225, 219, 0.62)";
      ctx.lineWidth = 1.1;
      ctx.setLineDash([4, 4]);
      ctx.beginPath();
      ctx.moveTo(x, y);
      ctx.lineTo(x + dx, y + dy);
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.beginPath();
      ctx.arc(x + dx, y + dy, 9, 0, Math.PI * 2);
      ctx.stroke();
      ctx.restore();
    },
    Math.max(Math.abs(dx), Math.abs(dy)) + 16,
  );
}

function drawAgentTrails(
  p: p5,
  world: PublicWorldSnapshot,
  camera: Camera,
  selectedAgentId: string | null,
  visualAgentPositions: ReadonlyMap<string, VisualAgentPosition>,
): void {
  // p5 fills every shape while a fill is set, and a line has no area to fill; skip that call.
  p.noFill();
  for (const agent of world.agents) {
    const selected = agent.id === selectedAgentId;
    // Like the paper's trajectory figures, show a deterministic subset to preserve legibility.
    if (!selected && Number(agent.id.slice(1)) % 4 !== 0) continue;
    const points = agent.trail.map((point) => ({ ...point }));
    const visual = visualAgentPositions.get(agent.id);
    if (visual && points.length) points[points.length - 1] = { x: visual.x, y: visual.y };
    if (points.length < 2) continue;
    for (let index = 1; index < points.length; index += 1) {
      const from = points[index - 1]!;
      const to = points[index]!;
      const age = index / points.length;
      const dx = wrappedDelta(from.x, to.x, WORLD_WIDTH) * CELL;
      const dy = wrappedDelta(from.y, to.y, WORLD_HEIGHT) * CELL;
      visibleCopies(
        p,
        from,
        camera,
        (x, y) => {
          p.stroke(
            `hsla(${agent.color}, 72%, 72%, ${selected ? 0.25 + age * 0.65 : 0.05 + age * 0.2})`,
          );
          p.strokeWeight(selected ? 1.6 : 0.75);
          p.line(x, y, x + dx, y + dy);
        },
        // A segment stays within its own length of its start.
        Math.max(Math.abs(dx), Math.abs(dy)) + 4,
      );
    }
    if (selected) {
      const start = points[0]!;
      visibleCopies(
        p,
        start,
        camera,
        (x, y) => {
          p.noFill();
          p.stroke(242, 237, 207, 150);
          p.strokeWeight(1);
          p.circle(x, y, 5);
        },
        8,
      );
    }
  }
}

function drawSpeech(
  p: p5,
  world: PublicWorldSnapshot,
  camera: Camera,
  visualAgentPositions: ReadonlyMap<string, VisualAgentPosition>,
): void {
  const active = world.messages.filter((message) => world.tick - message.tick <= 20).slice(0, 5);
  active.forEach((message, index) => {
    const senderAgent = world.agents.find((agent) => agent.id === message.fromId);
    const recipientAgent = world.agents.find((agent) => agent.id === message.toId);
    if (!senderAgent || !recipientAgent) return;
    const sender = visualAgentPositions.get(senderAgent.id) ?? senderAgent;
    const recipient = visualAgentPositions.get(recipientAgent.id) ?? recipientAgent;
    const age = world.tick - message.tick;
    const alpha = Math.max(0.22, 1 - age / 22);
    visibleCopies(p, sender, camera, (x, y) => {
      const targetX = x + wrappedDelta(sender.x, recipient.x, WORLD_WIDTH) * CELL;
      const targetY = y + wrappedDelta(sender.y, recipient.y, WORLD_HEIGHT) * CELL;
      p.push();
      p.stroke(219, 244, 92, 95 * alpha);
      p.strokeWeight(0.7);
      const context = p.drawingContext as CanvasRenderingContext2D;
      context.setLineDash([2, 3]);
      p.line(x, y - 6, targetX, targetY - 6);
      context.setLineDash([]);
      p.textFont("Silkscreen");
      p.textSize(10);
      const width = Math.min(166, p.textWidth(message.text) + 16);
      const displayText = fitOverlayText(message.text, width - 12, (text) => p.textWidth(text));
      const screenX = (x - camera.x) * camera.zoom + p.width / 2;
      const screenY = (y - camera.y) * camera.zoom + p.height / 2;
      const botOverlayClearance = 7 * camera.zoom + 25;
      const [anchorX, anchorY] = clampOverlayAnchor(
        screenX,
        screenY - botOverlayClearance - (index % 3) * 21,
        width,
        p.width,
        p.height,
      );
      p.translate(x + (anchorX - screenX) / camera.zoom, y + (anchorY - screenY) / camera.zoom);
      p.scale(1 / camera.zoom);
      p.noStroke();
      p.fill(7, 19, 20, 225 * alpha);
      p.rect(-width / 2, -9, width, 18, 3);
      p.fill(239, 243, 207, 255 * alpha);
      p.textAlign(p.CENTER, p.CENTER);
      p.text(displayText, 0, 0);
      p.pop();
    });
  });
}

function drawStation(p: p5, station: Station, x: number, y: number): void {
  const glyph: Record<Station["kind"], string> = {
    wash: hackerNoonGlyph.rain,
    grind: hackerNoonGlyph.cog,
    weave: hackerNoonGlyph.grid,
    foundry: hackerNoonGlyph.shapes,
    assay: hackerNoonGlyph.search,
  };
  p.push();
  p.translate(Math.round(x), Math.round(y));
  p.noStroke();
  p.fill(18, 31, 30, 185);
  p.rect(-8, -8, 16, 16);
  p.fill(238, 222, 155);
  p.textFont("iconfont");
  p.textAlign(p.CENTER, p.CENTER);
  p.textSize(11);
  p.text(glyph[station.kind], 0, 1);
  p.pop();
}

function drawArtifact(
  p: p5,
  artifact: Artifact,
  x: number,
  y: number,
  tick: number,
  hovered = false,
): void {
  const pulse = 0.8 + Math.sin((tick + artifact.builtAt) * 0.08) * 0.2;
  p.push();
  p.translate(Math.round(x), Math.round(y));
  if (hovered) {
    p.noFill();
    p.stroke(219, 244, 92, 210);
    p.strokeWeight(1.2);
    p.circle(0, 0, 22);
  }
  p.noStroke();
  p.fill(12, 24, 25, 115);
  p.quad(0, -9, 9, 0, 0, 9, -9, 0);
  p.fill(materialColor[artifact.material]);
  p.textFont("iconfont");
  p.textAlign(p.CENTER, p.CENTER);
  p.textSize(artifact.validated ? 10 * pulse : 8);
  p.text(hackerNoonGlyph.shapes, 0, 1);
  p.fill(255, 239, 183, 210);
  p.textFont("monospace");
  p.textSize(7);
  p.text(materialRune[artifact.material], 8, 6);
  if (artifact.generation > 1) {
    p.fill(255, 239, 183, 190);
    p.textFont("iconfont");
    p.textSize(7);
    p.text(hackerNoonGlyph.fork, -8, 6);
  }
  p.pop();
}

function drawGeneratedBot(p: p5, appearance: BotAppearance): void {
  p.noStroke();
  for (const layer of appearance.layers.slice(0, 3)) {
    p.fill(`${layer.color}24`);
    p.circle((layer.x - 32) * 0.16, (layer.y - 32) * 0.16, 9 + (layer.radius - 17) * 0.18);
  }

  p.stroke(appearance.secondary);
  p.strokeWeight(1);
  p.noFill();
  if (appearance.antenna === "pin") {
    p.line(0, -6, 0, -9);
    p.point(0, -10);
  } else if (appearance.antenna === "fork") {
    p.line(-2, -5, -4, -9);
    p.line(2, -5, 4, -9);
  } else if (appearance.antenna === "dish") {
    p.line(0, -5, 0, -8);
    p.arc(0, -8, 6, 4, 0, p.PI);
  } else if (appearance.antenna === "ears") {
    p.line(-4, -4, -7, -8);
    p.line(4, -4, 7, -8);
  }

  p.noStroke();
  p.fill(appearance.secondary);
  p.rect(appearance.podSide < 0 ? -8 : 6, -2, 2, 7);
  p.rect(-4, 5, 3, 2);
  p.rect(1, 5, 3, 2);
  p.fill(appearance.primary);
  if (appearance.shell === "round") p.rect(-6, -6, 12, 12, 4);
  else if (appearance.shell === "diamond") p.quad(0, -8, 7, 0, 0, 8, -7, 0);
  else if (appearance.shell === "hex") {
    p.beginShape();
    p.vertex(-5, -7);
    p.vertex(5, -7);
    p.vertex(8, 0);
    p.vertex(5, 7);
    p.vertex(-5, 7);
    p.vertex(-8, 0);
    p.endShape(p.CLOSE);
  } else if (appearance.shell === "tall") p.rect(-5, -8, 10, 15, 2);
  else p.rect(-6, -6, 12, 12, 1);

  p.fill(appearance.shadow);
  if (appearance.eyes === "cyclops") {
    p.rect(-3, -3, 6, 4, 2);
    p.fill(appearance.highlight);
    p.rect(-1, -2, 2, 2);
  } else if (appearance.eyes === "bar") {
    p.rect(-4, -3, 8, 3, 1);
    p.fill(appearance.highlight);
    p.rect(-3, -2, 6, 1);
  } else if (appearance.eyes === "triad") {
    p.rect(-4, -3, 2, 2);
    p.rect(-1, -3, 2, 2);
    p.rect(2, -3, 2, 2);
  } else if (appearance.eyes === "split") {
    p.triangle(-5, -3, -1, -2, -5, 0);
    p.triangle(5, -3, 1, -2, 5, 0);
  } else {
    p.rect(-4, -3, 3, 3, 1);
    p.rect(1, -3, 3, 3, 1);
  }
  p.fill(appearance.secondary);
  p.rect(-3, 2, 6, 2);
  p.fill(appearance.highlight);
  p.rect(appearance.podSide < 0 ? -5 : 3, 3, 2, 2);
}

function drawAgent(
  p: p5,
  agent: Agent,
  x: number,
  y: number,
  selected: boolean,
  worldSeed: number,
  cameraZoom: number,
): void {
  p.push();
  p.translate(Math.round(x), Math.round(y));
  if (selected) {
    const pulse = 11 + Math.sin(p.frameCount * 0.12) * 2;
    p.noFill();
    p.stroke("#dbf45c");
    p.strokeWeight(1);
    p.circle(0, 0, pulse * 2);
  }
  drawGeneratedBot(p, generateBotAppearance(`${worldSeed}:${agent.id}`));

  // The bounded action sandbox supplies a bot-selected Unicode action mark.
  p.push();
  p.translate(0, -7 - 8 / cameraZoom);
  p.scale(1 / cameraZoom);
  p.fill(8, 18, 19, 220);
  p.stroke(239, 243, 207, 110);
  p.strokeWeight(0.75);
  p.rect(-5, -5, 10, 10);
  p.noStroke();
  p.fill(modeColor[agent.mode]);
  p.textFont("Silkscreen");
  p.textAlign(p.CENTER, p.CENTER);
  p.textSize(8);
  p.text(agent.icon, 0, 0.5);
  p.pop();
  p.pop();
}

function drawAtmosphere(p: p5): void {
  const context = p.drawingContext as CanvasRenderingContext2D;
  const vignette = context.createRadialGradient(
    p.width / 2,
    p.height / 2,
    p.width * 0.12,
    p.width / 2,
    p.height / 2,
    p.width * 0.76,
  );
  vignette.addColorStop(0, "rgba(8, 20, 21, 0)");
  vignette.addColorStop(1, "rgba(8, 20, 21, 0.48)");
  context.fillStyle = vignette;
  context.fillRect(0, 0, p.width, p.height);
  p.noStroke();
  p.fill(242, 225, 171, 8);
  for (let index = 0; index < 70; index += 1) {
    const x = (index * 97 + p.frameCount * 0.07) % p.width;
    const y = (index * 53 + Math.sin(index + p.frameCount * 0.004) * 20 + p.height) % p.height;
    p.rect(x, y, 1, 1);
  }
}
