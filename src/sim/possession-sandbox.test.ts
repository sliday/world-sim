import { describe, expect, it } from "vite-plus/test";
import {
  createInitialWorld,
  executeManualAction,
  hydrateWorldFromSnapshot,
  publicSnapshot,
} from "./engine";
import {
  PossessionSandboxController,
  relativeBearingDeg,
  sampleTerrainHeight,
  sampleWalkFloorHeight,
  scanLookTarget,
  stepPlayerMovement,
  WATER_SURFACE_Y,
  wrapCoord,
  wrappedDelta,
  wrappedDistance,
  yawToCompassDeg,
  type IMovementInput,
} from "./possession-sandbox";
import { WORLD_HEIGHT, WORLD_WIDTH, type Artifact } from "./types";

const IDLE_INPUT: IMovementInput = {
  forward: false,
  backward: false,
  left: false,
  right: false,
  sprint: false,
  jump: false,
};

function makeSnapshot() {
  const world = createInitialWorld(260826081, 0);
  return publicSnapshot(world, false);
}

describe("first-person bot possession sandbox", () => {
  it("wraps toroidal coordinates, deltas, and terrain heights seamlessly across planet edges", () => {
    expect(wrapCoord(-1.5, WORLD_WIDTH)).toBeCloseTo(WORLD_WIDTH - 1.5, 9);
    expect(wrappedDelta(95, 1, WORLD_WIDTH)).toBe(2);
    expect(wrappedDelta(1, 95, WORLD_WIDTH)).toBe(-2);
    expect(wrappedDistance(95, 71, 1, 1)).toBeCloseTo(Math.hypot(2, 2), 9);

    const snapshot = makeSnapshot();
    expect(sampleTerrainHeight(snapshot, 0, 12.3)).toBeCloseTo(
      sampleTerrainHeight(snapshot, WORLD_WIDTH, 12.3),
      9,
    );
    expect(sampleTerrainHeight(snapshot, 18.7, 0)).toBeCloseTo(
      sampleTerrainHeight(snapshot, 18.7, WORLD_HEIGHT),
      9,
    );

    // Every tile keeps the hover floor strictly above the ocean surface.
    for (let y = 0; y < WORLD_HEIGHT; y += 6) {
      for (let x = 0; x < WORLD_WIDTH; x += 6) {
        expect(sampleWalkFloorHeight(snapshot, x + 0.5, y + 0.5)).toBeGreaterThan(WATER_SURFACE_Y);
      }
    }
  });

  it("aligns Three.js yaw, compass headings, and relative target bearings consistently", () => {
    expect(yawToCompassDeg(0)).toBeCloseTo(0, 6);
    expect(yawToCompassDeg(-Math.PI / 2)).toBeCloseTo(90, 6);
    expect(yawToCompassDeg(Math.PI)).toBeCloseTo(180, 6);
    expect(yawToCompassDeg(Math.PI / 2)).toBeCloseTo(270, 6);

    const pose = { x: 20, y: 20, altitude: 0, vy: 0, yaw: 0, pitch: 0, speed: 0 };
    expect(relativeBearingDeg(pose, 20, 15)).toBeCloseTo(0, 6); // due North
    expect(relativeBearingDeg(pose, 25, 20)).toBeCloseTo(90, 6); // due East
    expect(relativeBearingDeg(pose, 15, 20)).toBeCloseTo(-90, 6); // due West

    pose.yaw = -Math.PI / 2; // facing East
    expect(relativeBearingDeg(pose, 25, 20)).toBeCloseTo(0, 6);
  });

  it("moves forward along camera yaw, supports hover-hop, and forks sandbox without mutating live state", () => {
    const live = makeSnapshot();
    const liveBefore = structuredClone(live);
    const bot = live.agents[0]!;
    const controller = new PossessionSandboxController(live, bot.id);

    expect(controller.mode).toBe("spectate");
    const spectateHud = controller.step(0.05, IDLE_INPUT, false);
    expect(spectateHud.mode).toBe("spectate");
    expect(spectateHud.agent.id).toBe(bot.id);

    // Pressing W + Space automatically forks into local sandbox mode.
    const startY = controller.pose.y;
    controller.pose.yaw = 0; // face North (-Y)
    const hud = controller.step(0.1, { ...IDLE_INPUT, forward: true, jump: true }, true);
    expect(controller.mode).toBe("sandbox");
    expect(hud.mode).toBe("sandbox");
    expect(wrappedDelta(startY, controller.pose.y, WORLD_HEIGHT)).toBeLessThan(0);
    expect(controller.pose.altitude).toBeGreaterThan(0);

    // Stepping > 1s advances the other 99 bots while preserving live snapshot immutability.
    const beforeTick = controller.activeSnapshot.tick;
    for (let i = 0; i < 12; i += 1) controller.step(0.1, IDLE_INPUT, true);
    expect(controller.activeSnapshot.tick).toBeGreaterThan(beforeTick);
    expect(live).toEqual(liveBefore);

    // Returning to live discards the local fork cleanly.
    controller.returnToLive();
    expect(controller.mode).toBe("spectate");
    expect(controller.activeSnapshot.tick).toBe(live.tick);
  });

  it("executes real deterministic gather, build, inspect, repair, and speak actions in sandbox", () => {
    const snapshot = makeSnapshot();
    const world = hydrateWorldFromSnapshot(snapshot);
    const bot = world.agents[0]!;

    // Place bot on a rich mineral tile and gather.
    const mineralIndex = world.terrain.findIndex(
      (tile) => tile.terrain === "mineral" && tile.richness >= 0.4,
    );
    expect(mineralIndex).toBeGreaterThanOrEqual(0);
    bot.x = mineralIndex % WORLD_WIDTH;
    bot.y = Math.floor(mineralIndex / WORLD_WIDTH);
    bot.inventory.mineral = 0;
    const gatherRes = executeManualAction(world, bot.id, "gather");
    expect(gatherRes.ok).toBe(true);
    expect(bot.inventory.mineral).toBeGreaterThan(0);

    // Move bot to the foundry station with materials and build a real artifact.
    const foundry = world.stations.find((station) => station.kind === "foundry")!;
    bot.x = foundry.x;
    bot.y = foundry.y;
    bot.inventory.mineral = 6;
    bot.inventory.water = 3;
    const buildCountBefore = world.artifacts.length;
    const buildRes = executeManualAction(world, bot.id, "build");
    expect(buildRes.ok).toBe(true);
    expect(world.artifacts.length).toBe(buildCountBefore + 1);

    // Move a second bot next to that artifact to inspect and repair it.
    const built = world.artifacts.at(-1)!;
    built.health = 0.5;
    const peer = world.agents[1]!;
    peer.x = built.x;
    peer.y = built.y;
    peer.inventory.water = 2;

    const inspectRes = executeManualAction(world, peer.id, "inspect");
    expect(inspectRes.ok).toBe(true);
    expect(built.adopters).toContain(peer.id);

    const repairRes = executeManualAction(world, peer.id, "repair");
    expect(repairRes.ok).toBe(true);
    expect(built.health).toBeGreaterThan(0.5);
    expect(peer.inventory.water).toBeCloseTo(1.8, 6);

    // Broadcast speech reaches the nearby bot.
    const speakRes = executeManualAction(world, bot.id, "speak", {
      speech: "Mineral foundry online here.",
    });
    expect(speakRes.ok).toBe(true);
    expect(bot.lastSpeech).toBe("Mineral foundry online here.");
  });

  it("scans bots, artifacts, and terrain in the center visor reticle and supports body-hopping", () => {
    const snapshot = makeSnapshot();
    const viewer = snapshot.agents[0]!;
    const targetBot = snapshot.agents[1]!;
    viewer.x = 30;
    viewer.y = 30;
    targetBot.x = 30;
    targetBot.y = 26; // 4 tiles due North (-Y)

    const pose = { x: 30.5, y: 30.5, altitude: 0, vy: 0, yaw: 0, pitch: -0.05, speed: 0 };
    const hitAgent = scanLookTarget(snapshot, pose, viewer.id);
    expect(hitAgent?.kind).toBe("agent");
    expect(hitAgent?.id).toBe(targetBot.id);

    // Place an artifact directly to the East and look East.
    const art: Artifact = {
      id: "T000010-A003",
      name: "Basalt Collector",
      x: 33,
      y: 30,
      material: "mineral",
      health: 0.9,
      performance: 0.7,
      generation: 3,
      creatorId: "A003",
      authors: ["A003"],
      contributors: ["A003"],
      adopters: [],
      controller: { sensor: "contamination", threshold: 0.3, action: "remediate", revision: 1 },
      builtAt: 10,
      uses: 2,
      validated: true,
    };
    snapshot.artifacts = [art];
    pose.yaw = -Math.PI / 2; // East
    pose.pitch = 0.05;
    const hitArtifact = scanLookTarget(snapshot, pose, viewer.id);
    expect(hitArtifact?.kind).toBe("artifact");
    expect(hitArtifact?.id).toBe(art.id);

    // Body-hopping switches possessedId cleanly.
    const controller = new PossessionSandboxController(snapshot, viewer.id);
    expect(controller.switchAgent(targetBot.id)).toBe(true);
    expect(controller.possessedId).toBe(targetBot.id);
    const nextId = controller.cycleAgent(1);
    expect(nextId).toBe(snapshot.agents[2]!.id);
  });

  it("wraps continuous player movement smoothly past the northern edge", () => {
    const snapshot = makeSnapshot();
    const pose = { x: 10.5, y: 0.2, altitude: 0, vy: 0, yaw: 0, pitch: 0, speed: 0 };
    stepPlayerMovement(pose, { ...IDLE_INPUT, forward: true, sprint: true }, 0.1, snapshot);
    expect(pose.y).toBeGreaterThan(WORLD_HEIGHT - 1);
  });
});
