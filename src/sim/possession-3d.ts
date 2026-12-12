import * as THREE from "three";
import { generateBotAppearance, type BotAppearance } from "./bot-appearance";
import type { IManualActionOutcome, ManualActionKind } from "./engine";
import { PossessionAudioEngine } from "./possession-audio";
import {
  BOT_EYE_HEIGHT,
  PossessionSandboxController,
  sampleTerrainHeight,
  sampleWalkFloorHeight,
  TILE_WORLD_SCALE,
  tileAtWrapped,
  toroidalHash,
  WATER_SURFACE_Y,
  wrappedDelta,
  type IMovementInput,
  type IPossessionHudState,
} from "./possession-sandbox";
import {
  buildRadarBlips,
  computeActionReadiness,
  computeStormAtmosphere,
  findArtifactLineagePairs,
  type IActionReadiness,
  type IAtmosphereMood,
  type IRadarBlip,
} from "./qol-helpers";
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

const PATCH_RADIUS_TILES = 25;
const PATCH_TILES = PATCH_RADIUS_TILES * 2;
const PATCH_WORLD_SIZE = PATCH_TILES * TILE_WORLD_SCALE;
const TERRAIN_SEGMENTS = PATCH_TILES * 2;
const MAX_FLORA_INSTANCES = 1_400;

const TERRAIN_RGB: Readonly<Record<TerrainKind, [number, number, number]>> = {
  "deep-water": [0.07, 0.2, 0.27],
  tidal: [0.18, 0.43, 0.46],
  plain: [0.64, 0.72, 0.49],
  fungus: [0.36, 0.54, 0.4],
  mineral: [0.51, 0.45, 0.42],
  cellulose: [0.73, 0.64, 0.4],
  chitin: [0.67, 0.45, 0.37],
};

const MATERIAL_HEX: Readonly<Record<MaterialKind, number>> = {
  water: 0x7de1db,
  fungus: 0xa8dc78,
  mineral: 0xffd272,
  cellulose: 0xf1e09f,
  chitin: 0xff8c73,
};

const STATION_HEX: Readonly<Record<Station["kind"], number>> = {
  wash: 0x7de1db,
  assay: 0xa8dc78,
  foundry: 0xffd272,
  weave: 0xf1e09f,
  grind: 0xff8c73,
};

const MODE_HEX: Readonly<Record<Agent["mode"], number>> = {
  surveying: 0xeff3cf,
  harvesting: 0x7de1db,
  fabricating: 0xffd272,
  maintaining: 0xa8dc78,
  forking: 0xf493d1,
  crafting: 0xbf93e0,
  creating: 0xdbf45c,
};

/** Extended HUD payload delivered at ~15 Hz to the optical visor DOM overlay. */
export interface IPossessionVisorFrame extends IPossessionHudState {
  readiness: IActionReadiness;
  radarBlips: IRadarBlip[];
  atmosphere: IAtmosphereMood;
  muted: boolean;
}

/** Callbacks from the 3D possession viewer back to the visor HUD overlay. */
export interface IPossessionViewerCallbacks {
  onHudUpdate: (hud: IPossessionVisorFrame) => void;
  onPointerLockChange: (locked: boolean) => void;
  onSpeakPrompt?: () => void;
  onExitRequest: () => void;
}

/** Public control handle returned by `createPossessionViewer`. */
export interface IPossessionViewer {
  updateLiveSnapshot: (snapshot: PublicWorldSnapshot) => void;
  switchAgent: (agentId: string) => void;
  cycleAgent: (delta: 1 | -1) => void;
  enterSandbox: () => void;
  returnToLive: () => void;
  triggerAction: (kind: ManualActionKind, speech?: string) => IManualActionOutcome;
  triggerScanPulse: () => void;
  requestPointerLock: () => void;
  possessLookTarget: () => boolean;
  toggleMute: () => boolean;
  dispose: () => void;
}

interface IBotVisual {
  group: THREE.Group;
  halo: THREE.Mesh;
  haloMat: THREE.MeshBasicMaterial;
  labelSprite: THREE.Sprite;
  labelCanvas: HTMLCanvasElement;
  labelTexture: THREE.CanvasTexture;
  lastLabelKey: string;
  smoothX: number;
  smoothY: number;
  yaw: number;
  phase: number;
}

interface IArtifactVisual {
  group: THREE.Group;
  ring: THREE.Mesh;
  coreMat: THREE.MeshStandardMaterial;
  ringMat: THREE.MeshBasicMaterial;
  generation: number;
  material: MaterialKind;
}

interface IStationVisual {
  group: THREE.Group;
  outerRing: THREE.Mesh;
  innerRing: THREE.Mesh;
}

/** Build a procedural alien sky dome with deep teal zenith, sunlit mist horizon, and star glow. */
function createAlienSkyDome(): THREE.Mesh {
  const geo = new THREE.SphereGeometry(260, 32, 20);
  const mat = new THREE.ShaderMaterial({
    side: THREE.BackSide,
    depthWrite: false,
    uniforms: {
      uTopColor: { value: new THREE.Color(0x061419) },
      uMidColor: { value: new THREE.Color(0x133940) },
      uHorizonColor: { value: new THREE.Color(0x2d6664) },
      uSunDir: { value: new THREE.Vector3(0.48, 0.34, -0.8).normalize() },
      uSunColor: { value: new THREE.Color(0xf6df9b) },
    },
    vertexShader: `
      varying vec3 vDir;
      void main() {
        vDir = normalize(position);
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }
    `,
    fragmentShader: `
      uniform vec3 uTopColor;
      uniform vec3 uMidColor;
      uniform vec3 uHorizonColor;
      uniform vec3 uSunDir;
      uniform vec3 uSunColor;
      varying vec3 vDir;
      void main() {
        float h = clamp(vDir.y, 0.0, 1.0);
        vec3 col = mix(uHorizonColor, uMidColor, smoothstep(0.0, 0.28, h));
        col = mix(col, uTopColor, smoothstep(0.24, 0.85, h));
        float sunDot = max(dot(normalize(vDir), uSunDir), 0.0);
        col += uSunColor * pow(sunDot, 22.0) * 0.45;
        col += vec3(0.85, 0.96, 0.65) * pow(sunDot, 220.0) * 0.95;
        gl_FragColor = vec4(col, 1.0);
      }
    `,
  });
  return new THREE.Mesh(geo, mat);
}

/** Build the ringed gas giant, twin moon, and starfield hanging in the alien sky. */
function createCelestialGroup(seed: number): THREE.Group {
  const group = new THREE.Group();

  // Ringed alien gas giant.
  const planet = new THREE.Mesh(
    new THREE.SphereGeometry(26, 28, 20),
    new THREE.MeshStandardMaterial({
      color: 0x3b7d85,
      emissive: 0x16393f,
      emissiveIntensity: 0.75,
      roughness: 0.85,
      fog: false,
    }),
  );
  planet.position.set(-115, 76, -150);
  group.add(planet);

  const ring = new THREE.Mesh(
    new THREE.RingGeometry(33, 52, 48),
    new THREE.MeshBasicMaterial({
      color: 0xcbe8a2,
      side: THREE.DoubleSide,
      transparent: true,
      opacity: 0.36,
      fog: false,
    }),
  );
  ring.position.copy(planet.position);
  ring.rotation.set(1.22, 0.35, -0.28);
  group.add(ring);

  // Smaller glowing twin moon.
  const moon = new THREE.Mesh(
    new THREE.SphereGeometry(7.5, 20, 14),
    new THREE.MeshStandardMaterial({
      color: 0xf4c99a,
      emissive: 0x5c3e2b,
      emissiveIntensity: 0.6,
      roughness: 0.9,
      fog: false,
    }),
  );
  moon.position.set(112, 86, -135);
  group.add(moon);

  // Crisp upper-hemisphere starfield.
  const starCount = 520;
  const starPos = new Float32Array(starCount * 3);
  for (let i = 0; i < starCount; i += 1) {
    const u = toroidalHash(seed ^ 0x91e1, i, 3);
    const v = toroidalHash(seed ^ 0x7a2f, i, 11);
    const theta = u * Math.PI * 2;
    const phi = Math.acos(0.14 + v * 0.86);
    const r = 235;
    starPos[i * 3] = r * Math.sin(phi) * Math.cos(theta);
    starPos[i * 3 + 1] = r * Math.cos(phi);
    starPos[i * 3 + 2] = r * Math.sin(phi) * Math.sin(theta);
  }
  const starGeo = new THREE.BufferGeometry();
  starGeo.setAttribute("position", new THREE.BufferAttribute(starPos, 3));
  const stars = new THREE.Points(
    starGeo,
    new THREE.PointsMaterial({
      color: 0xf2edcf,
      size: 1.5,
      sizeAttenuation: false,
      transparent: true,
      opacity: 0.72,
      fog: false,
    }),
  );
  group.add(stars);
  return group;
}

/** Build a hovering 3D alien scientist bot matching its `BotAppearance` traits. */
function buildBotVisual(agent: Agent, seed: number): IBotVisual {
  const appearance: BotAppearance = generateBotAppearance(`${seed}:${agent.id}`);
  const group = new THREE.Group();

  const primaryMat = new THREE.MeshStandardMaterial({
    color: appearance.primary,
    roughness: 0.42,
    metalness: 0.25,
  });
  const secondaryMat = new THREE.MeshStandardMaterial({
    color: appearance.secondary,
    roughness: 0.48,
    metalness: 0.3,
  });
  const highlightMat = new THREE.MeshStandardMaterial({
    color: appearance.highlight,
    emissive: appearance.highlight,
    emissiveIntensity: 0.9,
    roughness: 0.2,
  });
  const visorMat = new THREE.MeshStandardMaterial({
    color: appearance.shadow,
    roughness: 0.25,
    metalness: 0.4,
  });

  // Chassis shell shape matching `bot-appearance.ts`.
  let bodyGeo: THREE.BufferGeometry;
  if (appearance.shell === "round") bodyGeo = new THREE.SphereGeometry(0.68, 16, 12);
  else if (appearance.shell === "diamond") bodyGeo = new THREE.OctahedronGeometry(0.76, 0);
  else if (appearance.shell === "hex") bodyGeo = new THREE.CylinderGeometry(0.64, 0.64, 1.08, 6);
  else if (appearance.shell === "tall") bodyGeo = new THREE.BoxGeometry(0.84, 1.38, 0.76);
  else bodyGeo = new THREE.BoxGeometry(1.02, 1.02, 0.92);

  const body = new THREE.Mesh(bodyGeo, primaryMat);
  body.position.y = 1.25;
  group.add(body);

  // Side utility pod.
  const pod = new THREE.Mesh(new THREE.BoxGeometry(0.24, 0.56, 0.4), secondaryMat);
  pod.position.set(appearance.podSide * 0.64, 1.18, 0);
  group.add(pod);

  // Visor plate & eyes facing -Z (forward).
  const visorPlate = new THREE.Mesh(new THREE.BoxGeometry(0.76, 0.34, 0.14), visorMat);
  visorPlate.position.set(0, 1.32, -0.46);
  group.add(visorPlate);

  if (appearance.eyes === "cyclops") {
    const eye = new THREE.Mesh(new THREE.SphereGeometry(0.13, 10, 8), highlightMat);
    eye.position.set(0, 1.32, -0.53);
    group.add(eye);
  } else if (appearance.eyes === "bar") {
    const bar = new THREE.Mesh(new THREE.BoxGeometry(0.6, 0.1, 0.08), highlightMat);
    bar.position.set(0, 1.32, -0.54);
    group.add(bar);
  } else if (appearance.eyes === "triad") {
    for (const ox of [-0.22, 0, 0.22]) {
      const eye = new THREE.Mesh(new THREE.BoxGeometry(0.11, 0.11, 0.08), highlightMat);
      eye.position.set(ox, 1.32, -0.54);
      group.add(eye);
    }
  } else {
    for (const ox of [-0.19, 0.19]) {
      const eye = new THREE.Mesh(new THREE.BoxGeometry(0.15, 0.14, 0.08), highlightMat);
      eye.position.set(ox, 1.32, -0.54);
      group.add(eye);
    }
  }

  // Antenna silhouette.
  const topY = appearance.shell === "tall" ? 1.96 : 1.82;
  if (appearance.antenna === "pin") {
    const stem = new THREE.Mesh(new THREE.CylinderGeometry(0.03, 0.03, 0.42, 6), secondaryMat);
    stem.position.set(0, topY + 0.18, 0);
    const tip = new THREE.Mesh(new THREE.SphereGeometry(0.09, 8, 8), highlightMat);
    tip.position.set(0, topY + 0.42, 0);
    group.add(stem, tip);
  } else if (appearance.antenna === "fork") {
    for (const side of [-1, 1]) {
      const prong = new THREE.Mesh(new THREE.CylinderGeometry(0.03, 0.03, 0.46, 6), secondaryMat);
      prong.position.set(side * 0.22, topY + 0.18, 0);
      prong.rotation.z = -side * 0.35;
      group.add(prong);
    }
  } else if (appearance.antenna === "dish") {
    const stem = new THREE.Mesh(new THREE.CylinderGeometry(0.03, 0.04, 0.28, 6), secondaryMat);
    stem.position.set(0, topY + 0.12, 0);
    const dish = new THREE.Mesh(
      new THREE.CylinderGeometry(0.28, 0.08, 0.14, 10, 1, true),
      highlightMat,
    );
    dish.position.set(0, topY + 0.3, 0);
    group.add(stem, dish);
  } else if (appearance.antenna === "ears") {
    for (const side of [-1, 1]) {
      const ear = new THREE.Mesh(new THREE.ConeGeometry(0.14, 0.4, 5), secondaryMat);
      ear.position.set(side * 0.42, topY + 0.08, 0);
      ear.rotation.z = -side * 0.28;
      group.add(ear);
    }
  }

  // Hover thruster halo tinted by live agent mode.
  const haloMat = new THREE.MeshBasicMaterial({
    color: MODE_HEX[agent.mode],
    transparent: true,
    opacity: 0.72,
    side: THREE.DoubleSide,
  });
  const halo = new THREE.Mesh(new THREE.RingGeometry(0.55, 0.78, 20), haloMat);
  halo.rotation.x = -Math.PI / 2;
  halo.position.y = 0.28;
  group.add(halo);

  // Floating holographic name + live speech sprite.
  const labelCanvas = document.createElement("canvas");
  labelCanvas.width = 320;
  labelCanvas.height = 96;
  const labelTexture = new THREE.CanvasTexture(labelCanvas);
  labelTexture.colorSpace = THREE.SRGBColorSpace;
  const labelSprite = new THREE.Sprite(
    new THREE.SpriteMaterial({
      map: labelTexture,
      transparent: true,
      depthWrite: false,
    }),
  );
  labelSprite.position.set(0, 2.85, 0);
  labelSprite.scale.set(4.1, 1.23, 1);
  group.add(labelSprite);

  return {
    group,
    halo,
    haloMat,
    labelSprite,
    labelCanvas,
    labelTexture,
    lastLabelKey: "",
    smoothX: agent.x + 0.5,
    smoothY: agent.y + 0.5,
    yaw: 0,
    phase: toroidalHash(seed, agent.x, agent.y) * Math.PI * 2,
  };
}

function updateBotLabel(visual: IBotVisual, agent: Agent): void {
  const speech = agent.lastSpeech ? agent.lastSpeech.slice(0, 36) : "";
  const key = `${agent.name}|${agent.mode}|${speech}`;
  if (key === visual.lastLabelKey) return;
  visual.lastLabelKey = key;
  const ctx = visual.labelCanvas.getContext("2d");
  if (!ctx) return;
  const w = visual.labelCanvas.width;
  const h = visual.labelCanvas.height;
  ctx.clearRect(0, 0, w, h);

  if (speech) {
    ctx.fillStyle = "rgba(9, 24, 26, 0.84)";
    ctx.strokeStyle = "rgba(125, 225, 219, 0.65)";
    ctx.lineWidth = 2;
    ctx.fillRect(10, 6, w - 20, 38);
    ctx.strokeRect(10, 6, w - 20, 38);
    ctx.fillStyle = "#f2edcf";
    ctx.font = "600 15px monospace";
    ctx.textAlign = "center";
    ctx.fillText(`“${speech}”`, w / 2, 30);
  }

  ctx.fillStyle = "rgba(9, 24, 26, 0.78)";
  ctx.fillRect(62, 52, w - 124, 34);
  ctx.strokeStyle = `#${MODE_HEX[agent.mode].toString(16).padStart(6, "0")}`;
  ctx.lineWidth = 2;
  ctx.strokeRect(62, 52, w - 124, 34);
  ctx.fillStyle = "#dbf45c";
  ctx.font = "700 16px monospace";
  ctx.textAlign = "center";
  ctx.fillText(`${agent.name.toUpperCase()} · ${agent.id}`, w / 2, 74);
  visual.labelTexture.needsUpdate = true;
}

/** Build a towering horizon processing-station monolith with beacon sky-beam. */
function buildStationVisual(station: Station): IStationVisual {
  const group = new THREE.Group();
  const accent = STATION_HEX[station.kind];

  const baseMat = new THREE.MeshStandardMaterial({
    color: 0x182a2d,
    roughness: 0.55,
    metalness: 0.45,
  });
  const glowMat = new THREE.MeshStandardMaterial({
    color: accent,
    emissive: accent,
    emissiveIntensity: 1.15,
    roughness: 0.25,
  });

  // Stepped obsidian plinth.
  const base1 = new THREE.Mesh(new THREE.CylinderGeometry(2.6, 3.2, 1.1, 6), baseMat);
  base1.position.y = 0.55;
  const base2 = new THREE.Mesh(new THREE.CylinderGeometry(1.7, 2.3, 1.4, 6), baseMat);
  base2.position.y = 1.65;
  group.add(base1, base2);

  // Three angled architectural pylons framing the glowing core.
  for (let i = 0; i < 3; i += 1) {
    const angle = (i * Math.PI * 2) / 3;
    const pylon = new THREE.Mesh(new THREE.BoxGeometry(0.55, 8.6, 0.85), baseMat);
    pylon.position.set(Math.cos(angle) * 1.45, 5.2, Math.sin(angle) * 1.45);
    pylon.rotation.y = -angle;
    pylon.rotation.z = 0.14;
    group.add(pylon);
  }

  // Levitating crystalline core.
  const core = new THREE.Mesh(new THREE.OctahedronGeometry(1.05, 0), glowMat);
  core.position.y = 5.4;
  group.add(core);

  // Counter-rotating holographic station rings.
  const ringMat = new THREE.MeshBasicMaterial({
    color: accent,
    transparent: true,
    opacity: 0.78,
  });
  const outerRing = new THREE.Mesh(new THREE.TorusGeometry(2.35, 0.08, 8, 32), ringMat);
  outerRing.position.y = 7.4;
  outerRing.rotation.x = Math.PI / 2;
  const innerRing = new THREE.Mesh(new THREE.TorusGeometry(1.65, 0.06, 8, 24), ringMat);
  innerRing.position.y = 5.4;
  group.add(outerRing, innerRing);

  // Tall translucent horizon sky-beam.
  const beam = new THREE.Mesh(
    new THREE.CylinderGeometry(0.18, 0.52, 46, 10, 1, true),
    new THREE.MeshBasicMaterial({
      color: accent,
      transparent: true,
      opacity: 0.14,
      side: THREE.DoubleSide,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
    }),
  );
  beam.position.y = 26;
  group.add(beam);

  return { group, outerRing, innerRing };
}

/** Build a multi-tier sculptural artifact construct scaled by generation and material. */
function buildArtifactVisual(artifact: Artifact): IArtifactVisual {
  const group = new THREE.Group();
  const accent = MATERIAL_HEX[artifact.material];
  const tiers = Math.min(4, Math.max(1, artifact.generation));

  const frameMat = new THREE.MeshStandardMaterial({
    color: 0x203538,
    roughness: 0.5,
    metalness: 0.4,
  });
  const coreMat = new THREE.MeshStandardMaterial({
    color: accent,
    emissive: accent,
    emissiveIntensity: 0.85,
    roughness: 0.25,
    metalness: 0.2,
  });

  const plinth = new THREE.Mesh(new THREE.CylinderGeometry(0.9, 1.15, 0.45, 6), frameMat);
  plinth.position.y = 0.22;
  group.add(plinth);

  for (let tier = 0; tier < tiers; tier += 1) {
    const scale = 1 - tier * 0.15;
    const node = new THREE.Mesh(
      new THREE.OctahedronGeometry(0.54 * scale, 0),
      tier % 2 === 0 ? coreMat : frameMat,
    );
    node.position.y = 1.05 + tier * 0.88;
    group.add(node);
  }

  const ringMat = new THREE.MeshBasicMaterial({
    color: artifact.validated ? 0xdbf45c : accent,
    transparent: true,
    opacity: 0.82,
  });
  const ring = new THREE.Mesh(new THREE.TorusGeometry(0.95 + tiers * 0.1, 0.055, 8, 24), ringMat);
  ring.position.y = 1.3 + tiers * 0.45;
  group.add(ring);

  return {
    group,
    ring,
    coreMat,
    ringMat,
    generation: artifact.generation,
    material: artifact.material,
  };
}

/**
 * Mount the lazy-loaded Three.js procedural No Man's Sky planet and Dungeon
 * Keeper first-person bot visor inside `host`.
 */
export function createPossessionViewer(
  host: HTMLElement,
  initialSnapshot: PublicWorldSnapshot,
  initialAgentId: string,
  callbacks: IPossessionViewerCallbacks,
): IPossessionViewer {
  const controller = new PossessionSandboxController(initialSnapshot, initialAgentId);
  let initialMuted = false;
  try {
    initialMuted = localStorage.getItem("stigmergy:visor-muted") === "true";
  } catch {
    initialMuted = false;
  }
  const audio = new PossessionAudioEngine(initialMuted);

  const scene = new THREE.Scene();
  const fogColor = new THREE.Color(0x194245);
  const sceneFog = new THREE.FogExp2(0x194245, 0.0128);
  scene.background = fogColor;
  scene.fog = sceneFog;

  const width = Math.max(1, host.clientWidth || window.innerWidth);
  const height = Math.max(1, host.clientHeight || window.innerHeight);
  const camera = new THREE.PerspectiveCamera(74, width / height, 0.15, 420);
  camera.rotation.order = "YXZ";

  const renderer = new THREE.WebGLRenderer({
    antialias: true,
    powerPreference: "high-performance",
  });
  renderer.setPixelRatio(Math.min(2, window.devicePixelRatio || 1));
  renderer.setSize(width, height);
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.16;
  renderer.domElement.className = "possession-canvas";
  host.appendChild(renderer.domElement);

  // Atmospheric lighting: warm alien sun + cool emerald sky bounce.
  const hemiLight = new THREE.HemisphereLight(0x9beae2, 0x263228, 0.95);
  scene.add(hemiLight);
  const sunLight = new THREE.DirectionalLight(0xfff1c9, 1.65);
  sunLight.position.set(48, 62, -64);
  scene.add(sunLight);
  const fillLight = new THREE.DirectionalLight(0x7de1db, 0.45);
  fillLight.position.set(-40, 26, 48);
  scene.add(fillLight);

  // Sky dome & celestial backdrop follow camera translation.
  const skyRoot = new THREE.Group();
  const skyDome = createAlienSkyDome();
  const skyUniforms = (skyDome.material as THREE.ShaderMaterial).uniforms;
  skyRoot.add(skyDome);
  skyRoot.add(createCelestialGroup(initialSnapshot.seed));
  scene.add(skyRoot);

  // Smooth procedural terrain patch re-centered toroidally around anchor tile.
  const terrainGeo = new THREE.PlaneGeometry(
    PATCH_WORLD_SIZE,
    PATCH_WORLD_SIZE,
    TERRAIN_SEGMENTS,
    TERRAIN_SEGMENTS,
  );
  terrainGeo.rotateX(-Math.PI / 2);
  const vertCount = terrainGeo.attributes.position!.count;
  const terrainColors = new Float32Array(vertCount * 3);
  terrainGeo.setAttribute("color", new THREE.BufferAttribute(terrainColors, 3));
  const terrainMat = new THREE.MeshStandardMaterial({
    vertexColors: true,
    roughness: 0.86,
    metalness: 0.06,
  });
  const terrainMesh = new THREE.Mesh(terrainGeo, terrainMat);
  scene.add(terrainMesh);

  // Shimmering alien ocean plane.
  const waterGeo = new THREE.PlaneGeometry(PATCH_WORLD_SIZE, PATCH_WORLD_SIZE, 24, 24);
  waterGeo.rotateX(-Math.PI / 2);
  const waterMat = new THREE.MeshStandardMaterial({
    color: 0x1c6974,
    emissive: 0x0b2c35,
    emissiveIntensity: 0.55,
    roughness: 0.14,
    metalness: 0.35,
    transparent: true,
    opacity: 0.8,
  });
  const waterMesh = new THREE.Mesh(waterGeo, waterMat);
  waterMesh.position.y = WATER_SURFACE_Y;
  scene.add(waterMesh);

  // Instanced procedural alien flora & geology (6 biome/hazard layers).
  const fungusStalkMesh = new THREE.InstancedMesh(
    new THREE.CylinderGeometry(0.11, 0.22, 1.5, 7),
    new THREE.MeshStandardMaterial({ color: 0x5c856b, roughness: 0.72 }),
    MAX_FLORA_INSTANCES,
  );
  const fungusCapMesh = new THREE.InstancedMesh(
    new THREE.ConeGeometry(0.95, 0.65, 9),
    new THREE.MeshStandardMaterial({
      color: 0xa8dc78,
      emissive: 0x4f7a24,
      emissiveIntensity: 0.65,
      roughness: 0.45,
    }),
    MAX_FLORA_INSTANCES,
  );
  const mineralMesh = new THREE.InstancedMesh(
    new THREE.ConeGeometry(0.55, 2.4, 6),
    new THREE.MeshStandardMaterial({
      color: 0xffd272,
      emissive: 0x4c3711,
      emissiveIntensity: 0.45,
      roughness: 0.22,
      metalness: 0.42,
      flatShading: true,
    }),
    MAX_FLORA_INSTANCES,
  );
  const celluloseMesh = new THREE.InstancedMesh(
    new THREE.CylinderGeometry(0.08, 0.15, 3.1, 6),
    new THREE.MeshStandardMaterial({
      color: 0xd9c277,
      emissive: 0x2f3b16,
      emissiveIntensity: 0.28,
      roughness: 0.65,
    }),
    MAX_FLORA_INSTANCES,
  );
  const chitinMesh = new THREE.InstancedMesh(
    new THREE.ConeGeometry(0.7, 2.2, 5),
    new THREE.MeshStandardMaterial({
      color: 0xd88369,
      emissive: 0x3b1812,
      emissiveIntensity: 0.25,
      roughness: 0.55,
      flatShading: true,
    }),
    MAX_FLORA_INSTANCES,
  );
  const tidalMesh = new THREE.InstancedMesh(
    new THREE.DodecahedronGeometry(0.38, 0),
    new THREE.MeshStandardMaterial({
      color: 0x7de1db,
      emissive: 0x1e6b6b,
      emissiveIntensity: 0.75,
      roughness: 0.35,
    }),
    MAX_FLORA_INSTANCES,
  );
  const contamMesh = new THREE.InstancedMesh(
    new THREE.OctahedronGeometry(0.42, 0),
    new THREE.MeshBasicMaterial({
      color: 0xc26bff,
      transparent: true,
      opacity: 0.42,
    }),
    MAX_FLORA_INSTANCES,
  );

  for (const mesh of [
    fungusStalkMesh,
    fungusCapMesh,
    mineralMesh,
    celluloseMesh,
    chitinMesh,
    tidalMesh,
    contamMesh,
  ]) {
    mesh.frustumCulled = false;
    scene.add(mesh);
  }

  // Drifting bioluminescent atmospheric pollen/spores around the visor.
  const sporeCount = 240;
  const sporeOffsets = new Float32Array(sporeCount * 3);
  for (let i = 0; i < sporeCount; i += 1) {
    sporeOffsets[i * 3] = (toroidalHash(initialSnapshot.seed ^ 0x11, i, 1) - 0.5) * 64;
    sporeOffsets[i * 3 + 1] = 0.6 + toroidalHash(initialSnapshot.seed ^ 0x22, i, 2) * 14;
    sporeOffsets[i * 3 + 2] = (toroidalHash(initialSnapshot.seed ^ 0x33, i, 3) - 0.5) * 64;
  }
  const sporeGeo = new THREE.BufferGeometry();
  sporeGeo.setAttribute("position", new THREE.BufferAttribute(sporeOffsets, 3));
  const sporePoints = new THREE.Points(
    sporeGeo,
    new THREE.PointsMaterial({
      color: 0xdbf45c,
      size: 0.22,
      transparent: true,
      opacity: 0.65,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
    }),
  );
  scene.add(sporePoints);

  // Expanding No Man's Sky terrain scan pulse wave.
  const scanRingMat = new THREE.MeshBasicMaterial({
    color: 0x7de1db,
    transparent: true,
    opacity: 0,
    side: THREE.DoubleSide,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
  });
  const scanRing = new THREE.Mesh(new THREE.RingGeometry(0.82, 1, 48), scanRingMat);
  scanRing.rotation.x = -Math.PI / 2;
  scanRing.visible = false;
  scene.add(scanRing);
  let scanPulseAge = -1;

  // Floating 3D plasma lineage arcs connecting parent -> child artifacts.
  const MAX_LINEAGE_VERTS = 1_600;
  const lineagePositions = new Float32Array(MAX_LINEAGE_VERTS * 3);
  const lineageGeo = new THREE.BufferGeometry();
  lineageGeo.setAttribute("position", new THREE.BufferAttribute(lineagePositions, 3));
  lineageGeo.setDrawRange(0, 0);
  const lineageLines = new THREE.LineSegments(
    lineageGeo,
    new THREE.LineBasicMaterial({
      color: 0xe995d0,
      transparent: true,
      opacity: 0.55,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
    }),
  );
  lineageLines.frustumCulled = false;
  scene.add(lineageLines);

  // Subtle glowing stigmergic trail breadcrumbs along recent bot paths.
  const MAX_TRAIL_POINTS = 1_200;
  const trailPositions = new Float32Array(MAX_TRAIL_POINTS * 3);
  const trailGeo = new THREE.BufferGeometry();
  trailGeo.setAttribute("position", new THREE.BufferAttribute(trailPositions, 3));
  trailGeo.setDrawRange(0, 0);
  const trailPoints = new THREE.Points(
    trailGeo,
    new THREE.PointsMaterial({
      color: 0x7de1db,
      size: 0.34,
      transparent: true,
      opacity: 0.48,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
    }),
  );
  trailPoints.frustumCulled = false;
  scene.add(trailPoints);

  // Dynamic entity pools.
  const stationVisuals = new Map<string, IStationVisual>();
  const artifactVisuals = new Map<string, IArtifactVisual>();
  const botVisuals = new Map<string, IBotVisual>();
  const dummy = new THREE.Object3D();

  let anchorX = Math.floor(controller.pose.x);
  let anchorY = Math.floor(controller.pose.y);
  let lastTerrainRebuildTick = -1;
  let lastOverlaySyncTick = -1;
  let diveProgress = 0; // 0 -> 1 Dungeon Keeper dive-in swoop

  const buildHudFrame = (hud: IPossessionHudState): IPossessionVisorFrame => {
    const world = controller.activeSnapshot;
    return {
      ...hud,
      readiness: computeActionReadiness(world, hud.agent, hud.pose.x, hud.pose.y),
      radarBlips: buildRadarBlips(world, hud.pose, controller.possessedId, 22),
      atmosphere: computeStormAtmosphere(world.tick, hud.tile.moisture, hud.tile.contamination),
      muted: audio.muted,
    };
  };

  /** Rebuild 3D artifact lineage arcs and nearby bot stigmergic trail breadcrumbs. */
  const rebuildLineageAndTrails = (world: PublicWorldSnapshot): void => {
    let lv = 0;
    const pairs = findArtifactLineagePairs(world.artifacts);
    for (const { parent, child } of pairs) {
      if (lv + 16 >= MAX_LINEAGE_VERTS) break;
      const px = wrappedDelta(anchorX, parent.x + 0.5, WORLD_WIDTH);
      const py = wrappedDelta(anchorY, parent.y + 0.5, WORLD_HEIGHT);
      const cx = wrappedDelta(anchorX, child.x + 0.5, WORLD_WIDTH);
      const cy = wrappedDelta(anchorY, child.y + 0.5, WORLD_HEIGHT);
      if (
        Math.abs(px) > PATCH_RADIUS_TILES &&
        Math.abs(cx) > PATCH_RADIUS_TILES &&
        Math.abs(py) > PATCH_RADIUS_TILES &&
        Math.abs(cy) > PATCH_RADIUS_TILES
      ) {
        continue;
      }
      if (Math.hypot(cx - px, cy - py) > PATCH_RADIUS_TILES * 1.4) continue;
      const p3x = px * TILE_WORLD_SCALE;
      const p3z = py * TILE_WORLD_SCALE;
      const p3y = sampleTerrainHeight(world, parent.x + 0.5, parent.y + 0.5) + 2.4;
      const c3x = cx * TILE_WORLD_SCALE;
      const c3z = cy * TILE_WORLD_SCALE;
      const c3y = sampleTerrainHeight(world, child.x + 0.5, child.y + 0.5) + 2.4;
      const arcLift = Math.min(8, 1.8 + Math.hypot(c3x - p3x, c3z - p3z) * 0.14);
      const segs = 6;
      for (let s = 0; s < segs; s += 1) {
        const t0 = s / segs;
        const t1 = (s + 1) / segs;
        const lift0 = Math.sin(t0 * Math.PI) * arcLift;
        const lift1 = Math.sin(t1 * Math.PI) * arcLift;
        lineagePositions[lv * 3] = p3x + (c3x - p3x) * t0;
        lineagePositions[lv * 3 + 1] = p3y + (c3y - p3y) * t0 + lift0;
        lineagePositions[lv * 3 + 2] = p3z + (c3z - p3z) * t0;
        lv += 1;
        lineagePositions[lv * 3] = p3x + (c3x - p3x) * t1;
        lineagePositions[lv * 3 + 1] = p3y + (c3y - p3y) * t1 + lift1;
        lineagePositions[lv * 3 + 2] = p3z + (c3z - p3z) * t1;
        lv += 1;
      }
    }
    lineageGeo.setDrawRange(0, lv);
    (lineageGeo.attributes.position as THREE.BufferAttribute).needsUpdate = true;

    let tp = 0;
    for (const agent of world.agents) {
      const isSelf = agent.id === controller.possessedId;
      if (!isSelf && Number(agent.id.slice(1)) % 3 !== 0) continue;
      for (let i = 0; i < agent.trail.length; i += 2) {
        if (tp >= MAX_TRAIL_POINTS) break;
        const pt = agent.trail[i]!;
        const dx = wrappedDelta(anchorX, pt.x + 0.5, WORLD_WIDTH);
        const dy = wrappedDelta(anchorY, pt.y + 0.5, WORLD_HEIGHT);
        if (Math.abs(dx) > PATCH_RADIUS_TILES || Math.abs(dy) > PATCH_RADIUS_TILES) continue;
        trailPositions[tp * 3] = dx * TILE_WORLD_SCALE;
        trailPositions[tp * 3 + 1] = sampleWalkFloorHeight(world, pt.x + 0.5, pt.y + 0.5) + 0.16;
        trailPositions[tp * 3 + 2] = dy * TILE_WORLD_SCALE;
        tp += 1;
      }
    }
    trailGeo.setDrawRange(0, tp);
    (trailGeo.attributes.position as THREE.BufferAttribute).needsUpdate = true;
    lastOverlaySyncTick = world.tick;
  };

  /** Rebuild the toroidal terrain height/color patch and biome flora around `(anchorX, anchorY)`. */
  const rebuildTerrainPatch = (world: PublicWorldSnapshot): void => {
    const posAttr = terrainGeo.attributes.position as THREE.BufferAttribute;
    const colAttr = terrainGeo.attributes.color as THREE.BufferAttribute;
    const step = PATCH_TILES / TERRAIN_SEGMENTS;

    for (let iz = 0; iz <= TERRAIN_SEGMENTS; iz += 1) {
      for (let ix = 0; ix <= TERRAIN_SEGMENTS; ix += 1) {
        const idx = iz * (TERRAIN_SEGMENTS + 1) + ix;
        const relTileX = -PATCH_RADIUS_TILES + ix * step;
        const relTileY = -PATCH_RADIUS_TILES + iz * step;
        const gx = anchorX + relTileX;
        const gy = anchorY + relTileY;

        const elev = sampleTerrainHeight(world, gx, gy);
        posAttr.setY(idx, elev);

        // Smoothly blend tile colors across neighboring grid cells + contamination tint.
        const t00 = tileAtWrapped(world, gx, gy);
        const t10 = tileAtWrapped(world, gx + 0.45, gy);
        const t01 = tileAtWrapped(world, gx, gy + 0.45);
        const c0 = TERRAIN_RGB[t00.terrain];
        const c1 = TERRAIN_RGB[t10.terrain];
        const c2 = TERRAIN_RGB[t01.terrain];
        const richnessBoost = 0.78 + t00.richness * 0.38;
        const wetDarken = 1 - t00.moisture * 0.14;
        let r = (c0[0] * 0.6 + c1[0] * 0.2 + c2[0] * 0.2) * richnessBoost * wetDarken;
        let g = (c0[1] * 0.6 + c1[1] * 0.2 + c2[1] * 0.2) * richnessBoost * wetDarken;
        let b = (c0[2] * 0.6 + c1[2] * 0.2 + c2[2] * 0.2) * richnessBoost * wetDarken;

        if (t00.contamination > 0.16) {
          const contamMix = Math.min(0.65, (t00.contamination - 0.16) * 0.9);
          r = r * (1 - contamMix) + 0.68 * contamMix;
          g = g * (1 - contamMix) + 0.25 * contamMix;
          b = b * (1 - contamMix) + 0.85 * contamMix;
        }
        colAttr.setXYZ(idx, Math.min(1, r), Math.min(1, g), Math.min(1, b));
      }
    }
    posAttr.needsUpdate = true;
    colAttr.needsUpdate = true;
    terrainGeo.computeVertexNormals();

    // Populate instanced biome flora/geology deterministically per wrapped tile.
    let fungusCount = 0;
    let mineralCount = 0;
    let celluloseCount = 0;
    let chitinCount = 0;
    let tidalCount = 0;
    let contamCount = 0;

    for (let dy = -PATCH_RADIUS_TILES; dy < PATCH_RADIUS_TILES; dy += 1) {
      for (let dx = -PATCH_RADIUS_TILES; dx < PATCH_RADIUS_TILES; dx += 1) {
        const tx = (((anchorX + dx) % WORLD_WIDTH) + WORLD_WIDTH) % WORLD_WIDTH;
        const ty = (((anchorY + dy) % WORLD_HEIGHT) + WORLD_HEIGHT) % WORLD_HEIGHT;
        const tile = world.terrain[ty * WORLD_WIDTH + tx]!;
        const h1 = toroidalHash(world.seed ^ 0x31a, tx, ty);
        const h2 = toroidalHash(world.seed ^ 0x82b, tx, ty);
        const h3 = toroidalHash(world.seed ^ 0x57c, tx, ty);

        const subX = dx + 0.18 + h1 * 0.64;
        const subY = dy + 0.18 + h2 * 0.64;
        const wx = subX * TILE_WORLD_SCALE;
        const wz = subY * TILE_WORLD_SCALE;
        const wy = sampleTerrainHeight(world, anchorX + subX, anchorY + subY);

        if (
          tile.terrain === "fungus" &&
          tile.richness > 0.12 &&
          h3 < 0.72 &&
          fungusCount < MAX_FLORA_INSTANCES
        ) {
          const scale = 0.6 + tile.richness * 1.15 + h1 * 0.4;
          dummy.position.set(wx, wy + 0.72 * scale, wz);
          dummy.rotation.set((h1 - 0.5) * 0.2, h2 * Math.PI * 2, (h2 - 0.5) * 0.2);
          dummy.scale.set(scale, scale, scale);
          dummy.updateMatrix();
          fungusStalkMesh.setMatrixAt(fungusCount, dummy.matrix);

          dummy.position.set(wx, wy + 1.52 * scale, wz);
          dummy.scale.set(scale * 1.12, scale * 0.85, scale * 1.12);
          dummy.updateMatrix();
          fungusCapMesh.setMatrixAt(fungusCount, dummy.matrix);
          fungusCount += 1;
        } else if (
          tile.terrain === "mineral" &&
          tile.richness > 0.12 &&
          h3 < 0.7 &&
          mineralCount < MAX_FLORA_INSTANCES
        ) {
          const scale = 0.65 + tile.richness * 1.35 + h2 * 0.5;
          dummy.position.set(wx, wy + 0.85 * scale, wz);
          dummy.rotation.set((h1 - 0.5) * 0.45, h3 * Math.PI * 2, (h2 - 0.5) * 0.45);
          dummy.scale.set(scale * 0.85, scale, scale * 0.85);
          dummy.updateMatrix();
          mineralMesh.setMatrixAt(mineralCount, dummy.matrix);
          mineralCount += 1;
        } else if (
          tile.terrain === "cellulose" &&
          tile.richness > 0.12 &&
          h3 < 0.78 &&
          celluloseCount < MAX_FLORA_INSTANCES
        ) {
          const scale = 0.75 + tile.richness * 1.25 + h1 * 0.5;
          dummy.position.set(wx, wy + 1.4 * scale, wz);
          dummy.rotation.set((h2 - 0.5) * 0.18, h1 * Math.PI * 2, (h1 - 0.5) * 0.18);
          dummy.scale.set(scale * 0.8, scale, scale * 0.8);
          dummy.updateMatrix();
          celluloseMesh.setMatrixAt(celluloseCount, dummy.matrix);
          celluloseCount += 1;
        } else if (
          tile.terrain === "chitin" &&
          tile.richness > 0.12 &&
          h3 < 0.65 &&
          chitinCount < MAX_FLORA_INSTANCES
        ) {
          const scale = 0.7 + tile.richness * 1.15 + h2 * 0.45;
          dummy.position.set(wx, wy + 0.9 * scale, wz);
          dummy.rotation.set((h1 - 0.5) * 0.5, h2 * Math.PI * 2, (h3 - 0.5) * 0.45);
          dummy.scale.set(scale, scale, scale * 0.65);
          dummy.updateMatrix();
          chitinMesh.setMatrixAt(chitinCount, dummy.matrix);
          chitinCount += 1;
        } else if (
          tile.terrain === "tidal" &&
          tile.richness > 0.18 &&
          h3 < 0.45 &&
          tidalCount < MAX_FLORA_INSTANCES
        ) {
          const scale = 0.5 + tile.richness * 0.85;
          dummy.position.set(wx, Math.max(WATER_SURFACE_Y - 0.08, wy + 0.12), wz);
          dummy.rotation.set(h1 * 2, h2 * 2, h3 * 2);
          dummy.scale.set(scale, scale * 0.75, scale);
          dummy.updateMatrix();
          tidalMesh.setMatrixAt(tidalCount, dummy.matrix);
          tidalCount += 1;
        }

        if (tile.contamination > 0.28 && h2 < 0.42 && contamCount < MAX_FLORA_INSTANCES) {
          const scale = 0.6 + tile.contamination * 1.5;
          dummy.position.set(wx, wy + 1.2 + h1 * 2.2, wz);
          dummy.rotation.set(h1 * 3, h2 * 3, h3 * 3);
          dummy.scale.set(scale * 0.7, scale * 1.35, scale * 0.7);
          dummy.updateMatrix();
          contamMesh.setMatrixAt(contamCount, dummy.matrix);
          contamCount += 1;
        }
      }
    }

    fungusStalkMesh.count = fungusCount;
    fungusCapMesh.count = fungusCount;
    mineralMesh.count = mineralCount;
    celluloseMesh.count = celluloseCount;
    chitinMesh.count = chitinCount;
    tidalMesh.count = tidalCount;
    contamMesh.count = contamCount;
    for (const mesh of [
      fungusStalkMesh,
      fungusCapMesh,
      mineralMesh,
      celluloseMesh,
      chitinMesh,
      tidalMesh,
      contamMesh,
    ]) {
      mesh.instanceMatrix.needsUpdate = true;
    }
    lastTerrainRebuildTick = world.tick;
  };

  rebuildTerrainPatch(controller.activeSnapshot);
  rebuildLineageAndTrails(controller.activeSnapshot);

  // Keyboard & pointer look controls.
  const input: IMovementInput = {
    forward: false,
    backward: false,
    left: false,
    right: false,
    sprint: false,
    jump: false,
  };
  let pointerLocked = false;
  let draggingLook = false;
  let lastPointerX = 0;
  let lastPointerY = 0;
  let lastManualLookAt = 0;
  let latestHud: IPossessionHudState | null = null;

  const applyLookDelta = (dx: number, dy: number): void => {
    controller.pose.yaw -= dx * 0.0028;
    controller.pose.pitch = Math.max(-1.22, Math.min(1.22, controller.pose.pitch - dy * 0.0024));
    lastManualLookAt = performance.now();
  };

  const onPointerLockChange = (): void => {
    pointerLocked = document.pointerLockElement === renderer.domElement;
    callbacks.onPointerLockChange(pointerLocked);
  };

  const onMouseMove = (event: MouseEvent): void => {
    if (pointerLocked) {
      applyLookDelta(event.movementX, event.movementY);
    } else if (draggingLook) {
      applyLookDelta(event.clientX - lastPointerX, event.clientY - lastPointerY);
      lastPointerX = event.clientX;
      lastPointerY = event.clientY;
    }
  };

  const onPointerDown = (event: PointerEvent): void => {
    if (event.button !== 0) return;
    audio.unlock();
    if (pointerLocked) {
      // Dungeon Keeper instant left-click body-hop when aiming at another bot.
      if (possessLookTarget()) audio.playDive();
      return;
    }
    draggingLook = true;
    lastPointerX = event.clientX;
    lastPointerY = event.clientY;
  };

  const onPointerUp = (): void => {
    draggingLook = false;
  };

  const onDoubleClick = (): void => {
    audio.unlock();
    if (!pointerLocked && renderer.domElement.requestPointerLock) {
      void renderer.domElement.requestPointerLock();
    }
  };

  const triggerScanPulse = (): void => {
    scanPulseAge = 0;
    scanRing.visible = true;
    audio.playScan();
  };

  const toggleMute = (): boolean => {
    const nextMuted = !audio.muted;
    audio.setMuted(nextMuted);
    try {
      localStorage.setItem("stigmergy:visor-muted", String(nextMuted));
    } catch {
      // Ignore storage errors in private browsing.
    }
    return nextMuted;
  };

  const possessLookTarget = (): boolean => {
    if (latestHud?.scanTarget?.kind !== "agent") return false;
    const switched = controller.switchAgent(latestHud.scanTarget.id);
    if (switched) {
      diveProgress = 0.45;
      audio.playDive();
      rebuildTerrainPatch(controller.activeSnapshot);
      rebuildLineageAndTrails(controller.activeSnapshot);
    }
    return switched;
  };

  const onKeyDown = (event: KeyboardEvent): void => {
    if (event.target instanceof HTMLInputElement || event.target instanceof HTMLTextAreaElement) {
      return;
    }
    audio.unlock();
    const code = event.code;
    if (code === "KeyW" || code === "ArrowUp") input.forward = true;
    else if (code === "KeyS" || code === "ArrowDown") input.backward = true;
    else if (code === "KeyA" || code === "ArrowLeft") input.left = true;
    else if (code === "KeyD" || code === "ArrowRight") input.right = true;
    else if (code === "ShiftLeft" || code === "ShiftRight") input.sprint = true;
    else if (code === "Space") {
      if (!input.jump && controller.pose.altitude <= 0.02) audio.playHop();
      input.jump = true;
      event.preventDefault();
    } else if (code === "KeyE") {
      const res = controller.triggerAction("gather");
      audio.playAction("gather", res.ok);
    } else if (code === "KeyB") {
      const res = controller.triggerAction("build");
      audio.playAction("build", res.ok);
    } else if (code === "KeyQ") {
      const res = controller.triggerAction("inspect");
      audio.playAction("inspect", res.ok);
    } else if (code === "KeyR") {
      const res = controller.triggerAction("repair");
      audio.playAction("repair", res.ok);
    } else if (code === "KeyT") {
      if (callbacks.onSpeakPrompt) {
        event.preventDefault();
        if (pointerLocked) document.exitPointerLock();
        callbacks.onSpeakPrompt();
      } else {
        const res = controller.triggerAction("speak");
        audio.playAction("speak", res.ok);
      }
    } else if (code === "KeyH") {
      triggerScanPulse();
      controller.triggerAction("scan");
    } else if (code === "KeyV") {
      possessLookTarget();
    } else if (code === "KeyM") {
      toggleMute();
    } else if (code === "BracketLeft") {
      controller.cycleAgent(-1);
      diveProgress = 0.5;
      audio.playDive();
    } else if (code === "BracketRight") {
      controller.cycleAgent(1);
      diveProgress = 0.5;
      audio.playDive();
    } else if (code === "Escape" && !pointerLocked) {
      callbacks.onExitRequest();
    }
  };

  const onKeyUp = (event: KeyboardEvent): void => {
    const code = event.code;
    if (code === "KeyW" || code === "ArrowUp") input.forward = false;
    else if (code === "KeyS" || code === "ArrowDown") input.backward = false;
    else if (code === "KeyA" || code === "ArrowLeft") input.left = false;
    else if (code === "KeyD" || code === "ArrowRight") input.right = false;
    else if (code === "ShiftLeft" || code === "ShiftRight") input.sprint = false;
    else if (code === "Space") input.jump = false;
  };

  const onResize = (): void => {
    const nextW = Math.max(1, host.clientWidth || window.innerWidth);
    const nextH = Math.max(1, host.clientHeight || window.innerHeight);
    camera.aspect = nextW / nextH;
    camera.updateProjectionMatrix();
    renderer.setSize(nextW, nextH);
  };

  document.addEventListener("pointerlockchange", onPointerLockChange);
  window.addEventListener("mousemove", onMouseMove);
  renderer.domElement.addEventListener("pointerdown", onPointerDown);
  window.addEventListener("pointerup", onPointerUp);
  renderer.domElement.addEventListener("dblclick", onDoubleClick);
  window.addEventListener("keydown", onKeyDown);
  window.addEventListener("keyup", onKeyUp);
  window.addEventListener("resize", onResize);

  let prevTime = performance.now();
  let lastHudEmit = 0;
  const calmHorizon = new THREE.Color(0x2d6664);
  const stormHorizon = new THREE.Color(0x3a2c4a);
  const activeHorizon = new THREE.Color();

  renderer.setAnimationLoop((now) => {
    if (document.hidden) {
      prevTime = now;
      return;
    }
    const dt = Math.min(0.1, Math.max(0.001, (now - prevTime) / 1000));
    prevTime = now;

    const userLooking = pointerLocked || draggingLook || now - lastManualLookAt < 3_500;
    const hud = controller.step(dt, input, userLooking);
    latestHud = hud;
    const world = controller.activeSnapshot;
    const pose = controller.pose;

    // Storm-synced alien sky, sun sweep, fog density, and ambient wind modulation.
    const mood = computeStormAtmosphere(world.tick, hud.tile.moisture, hud.tile.contamination);
    const sunX = Math.cos(mood.sunAzimuth) * 72;
    const sunY = 18 + mood.sunElevation * 78;
    const sunZ = Math.sin(mood.sunAzimuth) * 72;
    sunLight.position.set(sunX, sunY, sunZ);
    sunLight.intensity = 1.25 + mood.sunElevation * 0.65 - mood.storminess * 0.25;
    if (skyUniforms.uSunDir?.value instanceof THREE.Vector3) {
      skyUniforms.uSunDir.value.set(sunX, sunY, sunZ).normalize();
    }
    activeHorizon.copy(calmHorizon).lerp(stormHorizon, mood.storminess * 0.45);
    if (skyUniforms.uHorizonColor?.value instanceof THREE.Color) {
      skyUniforms.uHorizonColor.value.copy(activeHorizon);
    }
    sceneFog.color.copy(activeHorizon).multiplyScalar(0.65);
    sceneFog.density = mood.fogDensity;
    renderer.toneMappingExposure = mood.exposure;
    audio.updateAtmosphere(mood.storminess);

    // Re-center the toroidal terrain patch smoothly whenever the bot wanders 4 tiles from anchor.
    const anchorDistX = Math.abs(wrappedDelta(anchorX, pose.x, WORLD_WIDTH));
    const anchorDistY = Math.abs(wrappedDelta(anchorY, pose.y, WORLD_HEIGHT));
    if (
      anchorDistX >= 4 ||
      anchorDistY >= 4 ||
      Math.abs(world.tick - lastTerrainRebuildTick) >= 8
    ) {
      anchorX = Math.floor(pose.x);
      anchorY = Math.floor(pose.y);
      rebuildTerrainPatch(world);
      rebuildLineageAndTrails(world);
    } else if (world.tick !== lastOverlaySyncTick) {
      rebuildLineageAndTrails(world);
    }

    const camX = wrappedDelta(anchorX, pose.x, WORLD_WIDTH) * TILE_WORLD_SCALE;
    const camZ = wrappedDelta(anchorY, pose.y, WORLD_HEIGHT) * TILE_WORLD_SCALE;
    const floorY = sampleWalkFloorHeight(world, pose.x, pose.y);
    const bob =
      pose.altitude <= 0.02
        ? Math.sin(now * 0.0085) * Math.min(0.09, pose.speed * 0.025) +
          Math.sin(now * 0.0022) * 0.03
        : 0;

    // Dungeon Keeper orbital dive-in swoop animation.
    diveProgress = Math.min(1, diveProgress + dt * 1.9);
    const easeDive = 1 - Math.pow(1 - diveProgress, 3);
    const swoopHeight = (1 - easeDive) * 24;
    const swoopPitch = (1 - easeDive) * -0.82;
    const targetFov = 74 + (1 - easeDive) * 38;
    if (Math.abs(camera.fov - targetFov) > 0.05) {
      camera.fov = targetFov;
      camera.updateProjectionMatrix();
    }

    camera.position.set(camX, floorY + pose.altitude + BOT_EYE_HEIGHT + bob + swoopHeight, camZ);
    camera.rotation.set(pose.pitch + swoopPitch, pose.yaw, 0, "YXZ");

    // Keep sky dome and drifting spores centered around camera.
    skyRoot.position.set(camX, floorY, camZ);
    sporePoints.position.set(
      camX + Math.sin(now * 0.00035) * 2.5,
      floorY + Math.sin(now * 0.0006) * 0.8,
      camZ + Math.cos(now * 0.0003) * 2.5,
    );
    waterMesh.position.y = WATER_SURFACE_Y + Math.sin(now * 0.0018) * 0.05;

    // Update expanding terrain scan pulse.
    if (scanPulseAge >= 0) {
      scanPulseAge += dt;
      const progress = scanPulseAge / 1.45;
      if (progress >= 1) {
        scanPulseAge = -1;
        scanRing.visible = false;
      } else {
        const radius = 1.5 + progress * 48;
        scanRing.position.set(camX, floorY + 0.35, camZ);
        scanRing.scale.set(radius, radius, 1);
        scanRingMat.opacity = (1 - progress) * 0.72;
      }
    }

    // Sync processing stations in visible toroidal window.
    for (const station of world.stations) {
      let visual = stationVisuals.get(station.id);
      if (!visual) {
        visual = buildStationVisual(station);
        stationVisuals.set(station.id, visual);
        scene.add(visual.group);
      }
      const dx = wrappedDelta(anchorX, station.x + 0.5, WORLD_WIDTH);
      const dy = wrappedDelta(anchorY, station.y + 0.5, WORLD_HEIGHT);
      const visible =
        Math.abs(dx) <= PATCH_RADIUS_TILES + 3 && Math.abs(dy) <= PATCH_RADIUS_TILES + 3;
      visual.group.visible = visible;
      if (visible) {
        const sy = sampleTerrainHeight(world, station.x + 0.5, station.y + 0.5);
        visual.group.position.set(dx * TILE_WORLD_SCALE, sy, dy * TILE_WORLD_SCALE);
        visual.outerRing.rotation.z = now * 0.0007;
        visual.innerRing.rotation.y = -now * 0.0012;
        visual.innerRing.rotation.x = Math.sin(now * 0.0008) * 0.45;
      }
    }

    // Sync living artifacts.
    const liveArtifactIds = new Set<string>();
    for (const artifact of world.artifacts) {
      liveArtifactIds.add(artifact.id);
      let visual = artifactVisuals.get(artifact.id);
      if (
        visual &&
        (visual.generation !== artifact.generation || visual.material !== artifact.material)
      ) {
        scene.remove(visual.group);
        artifactVisuals.delete(artifact.id);
        visual = undefined;
      }
      if (!visual) {
        visual = buildArtifactVisual(artifact);
        artifactVisuals.set(artifact.id, visual);
        scene.add(visual.group);
      }
      const dx = wrappedDelta(anchorX, artifact.x + 0.5, WORLD_WIDTH);
      const dy = wrappedDelta(anchorY, artifact.y + 0.5, WORLD_HEIGHT);
      const visible =
        Math.abs(dx) <= PATCH_RADIUS_TILES + 1 && Math.abs(dy) <= PATCH_RADIUS_TILES + 1;
      visual.group.visible = visible;
      if (visible) {
        const ay = sampleTerrainHeight(world, artifact.x + 0.5, artifact.y + 0.5);
        visual.group.position.set(dx * TILE_WORLD_SCALE, ay, dy * TILE_WORLD_SCALE);
        const spin = 0.0009 + (artifact.lastService ?? 0) * 0.004;
        visual.ring.rotation.y = now * spin;
        visual.ring.rotation.x = Math.PI * 0.32 + Math.sin(now * 0.0015) * 0.25;
        visual.coreMat.emissiveIntensity = 0.25 + artifact.health * 0.95;
      }
    }
    for (const [id, visual] of artifactVisuals) {
      if (!liveArtifactIds.has(id)) {
        scene.remove(visual.group);
        artifactVisuals.delete(id);
      }
    }

    // Sync the 99 other autonomous bots in the visible toroidal horizon.
    for (const agent of world.agents) {
      let visual = botVisuals.get(agent.id);
      if (!visual) {
        visual = buildBotVisual(agent, world.seed);
        botVisuals.set(agent.id, visual);
        scene.add(visual.group);
      }
      if (agent.id === controller.possessedId) {
        visual.group.visible = false;
        continue;
      }
      const targetX = agent.x + 0.5;
      const targetY = agent.y + 0.5;
      const stepDx = wrappedDelta(visual.smoothX, targetX, WORLD_WIDTH);
      const stepDy = wrappedDelta(visual.smoothY, targetY, WORLD_HEIGHT);
      if (Math.hypot(stepDx, stepDy) > 6) {
        visual.smoothX = targetX;
        visual.smoothY = targetY;
      } else {
        const alpha = 1 - Math.exp(-dt * 4.5);
        visual.smoothX =
          (((visual.smoothX + stepDx * alpha) % WORLD_WIDTH) + WORLD_WIDTH) % WORLD_WIDTH;
        visual.smoothY =
          (((visual.smoothY + stepDy * alpha) % WORLD_HEIGHT) + WORLD_HEIGHT) % WORLD_HEIGHT;
        if (Math.hypot(stepDx, stepDy) > 0.05) {
          const desiredYaw = Math.atan2(-stepDx, -stepDy);
          const diff = ((desiredYaw - visual.yaw + Math.PI * 3) % (Math.PI * 2)) - Math.PI;
          visual.yaw += diff * Math.min(1, dt * 6);
        }
      }

      const dx = wrappedDelta(anchorX, visual.smoothX, WORLD_WIDTH);
      const dy = wrappedDelta(anchorY, visual.smoothY, WORLD_HEIGHT);
      const distTiles = Math.hypot(dx, dy);
      const visible = distTiles <= PATCH_RADIUS_TILES;
      visual.group.visible = visible;
      if (visible) {
        const by = sampleWalkFloorHeight(world, visual.smoothX, visual.smoothY);
        const hover = Math.sin(now * 0.0032 + visual.phase) * 0.14;
        visual.group.position.set(dx * TILE_WORLD_SCALE, by + hover, dy * TILE_WORLD_SCALE);
        visual.group.rotation.y = visual.yaw;
        visual.haloMat.color.setHex(MODE_HEX[agent.mode]);
        const near = distTiles <= 12;
        visual.labelSprite.visible = near;
        if (near) updateBotLabel(visual, agent);
      }
    }

    renderer.render(scene, camera);

    // Throttle DOM HUD updates to ~15 Hz so 60 fps WebGL stays silky smooth.
    if (now - lastHudEmit >= 66) {
      lastHudEmit = now;
      callbacks.onHudUpdate(buildHudFrame(hud));
    }
  });

  return {
    updateLiveSnapshot(snapshot) {
      controller.updateLiveSnapshot(snapshot);
    },
    switchAgent(agentId) {
      if (controller.switchAgent(agentId)) {
        diveProgress = 0.45;
        audio.playDive();
        anchorX = Math.floor(controller.pose.x);
        anchorY = Math.floor(controller.pose.y);
        rebuildTerrainPatch(controller.activeSnapshot);
        rebuildLineageAndTrails(controller.activeSnapshot);
      }
    },
    cycleAgent(delta) {
      controller.cycleAgent(delta);
      diveProgress = 0.5;
      audio.playDive();
      anchorX = Math.floor(controller.pose.x);
      anchorY = Math.floor(controller.pose.y);
      rebuildTerrainPatch(controller.activeSnapshot);
      rebuildLineageAndTrails(controller.activeSnapshot);
    },
    enterSandbox() {
      controller.enterSandbox();
      audio.unlock();
      callbacks.onHudUpdate(buildHudFrame(controller.step(0, input, true)));
    },
    returnToLive() {
      controller.returnToLive();
      anchorX = Math.floor(controller.pose.x);
      anchorY = Math.floor(controller.pose.y);
      rebuildTerrainPatch(controller.activeSnapshot);
      rebuildLineageAndTrails(controller.activeSnapshot);
      callbacks.onHudUpdate(buildHudFrame(controller.step(0, input, true)));
    },
    triggerAction(kind, speech) {
      if (kind === "scan") triggerScanPulse();
      const outcome = controller.triggerAction(kind, { speech });
      audio.playAction(kind, outcome.ok);
      callbacks.onHudUpdate(buildHudFrame(controller.step(0, input, true)));
      return outcome;
    },
    triggerScanPulse,
    requestPointerLock() {
      audio.unlock();
      if (!pointerLocked && renderer.domElement.requestPointerLock) {
        void renderer.domElement.requestPointerLock();
      }
    },
    possessLookTarget,
    toggleMute,
    dispose() {
      audio.dispose();
      renderer.setAnimationLoop(null);
      if (document.pointerLockElement === renderer.domElement) {
        document.exitPointerLock();
      }
      document.removeEventListener("pointerlockchange", onPointerLockChange);
      window.removeEventListener("mousemove", onMouseMove);
      renderer.domElement.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("pointerup", onPointerUp);
      renderer.domElement.removeEventListener("dblclick", onDoubleClick);
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("keyup", onKeyUp);
      window.removeEventListener("resize", onResize);

      for (const visual of botVisuals.values()) visual.labelTexture.dispose();
      scene.traverse((object) => {
        if (
          object instanceof THREE.Mesh ||
          object instanceof THREE.Points ||
          object instanceof THREE.LineSegments
        ) {
          object.geometry.dispose();
          const mats = Array.isArray(object.material) ? object.material : [object.material];
          for (const mat of mats) mat.dispose();
        }
      });
      renderer.dispose();
      renderer.domElement.remove();
    },
  };
}
