import { describe, expect, it } from "vite-plus/test";
import { createInitialWorld, publicSnapshot } from "./engine";
import {
  buildRadarBlips,
  computeActionReadiness,
  computeStormAtmosphere,
  findArtifactLineagePairs,
  parseDeepLinkParams,
  searchWorldEntities,
  selectedAgentTetherTarget,
} from "./qol-helpers";
import { WORLD_WIDTH, type Artifact } from "./types";

function makeArtifact(id: string, x: number, y: number, parentId?: string): Artifact {
  return {
    id,
    name: `Construct ${id}`,
    x,
    y,
    material: "mineral",
    health: 0.85,
    performance: 0.72,
    generation: parentId ? 2 : 1,
    parentId,
    creatorId: "A002",
    authors: parentId ? ["A001", "A002"] : ["A002"],
    contributors: ["A002"],
    adopters: [],
    controller: { sensor: "contamination", threshold: 0.3, action: "remediate", revision: 1 },
    builtAt: 10,
    uses: 1,
    validated: true,
  };
}

describe("QoL helper algorithms", () => {
  it("parses and validates ?bot and ?possess deep-link parameters strictly", () => {
    expect(parseDeepLinkParams("?bot=a014&possess=A043")).toEqual({
      botId: "A014",
      possessId: "A043",
    });
    expect(parseDeepLinkParams("?bot=invalid&possess=A9999")).toEqual({});
    expect(parseDeepLinkParams("")).toEqual({});
  });

  it("evaluates exact deterministic physical preconditions for visor hotbar readiness", () => {
    const world = createInitialWorld(260826081, 0);
    const snap = publicSnapshot(world, false);
    const bot = snap.agents[0]!;
    const peer = snap.agents[1]!;

    // Plain tile with no artifact or peer nearby -> gather/build/inspect/repair/speak all false.
    const plainIdx = snap.terrain.findIndex((tile) => tile.terrain === "plain");
    const px = plainIdx % WORLD_WIDTH;
    const py = Math.floor(plainIdx / WORLD_WIDTH);
    bot.inventory = { water: 0, fungus: 0, mineral: 0, cellulose: 0, chitin: 0 };
    snap.artifacts = [];
    for (const other of snap.agents) {
      if (other.id !== bot.id) {
        other.x = (px + 30) % WORLD_WIDTH;
        other.y = py;
      }
    }
    const emptyReadiness = computeActionReadiness(snap, bot, px + 0.5, py + 0.5);
    expect(emptyReadiness.gather).toBe(false);
    expect(emptyReadiness.build).toBe(false);
    expect(emptyReadiness.inspect).toBe(false);
    expect(emptyReadiness.repair).toBe(false);
    expect(emptyReadiness.speak).toBe(false);

    // Rich mineral tile -> gather ready.
    const minIdx = snap.terrain.findIndex(
      (tile) => tile.terrain === "mineral" && tile.richness >= 0.3,
    );
    const mx = minIdx % WORLD_WIDTH;
    const my = Math.floor(minIdx / WORLD_WIDTH);
    expect(computeActionReadiness(snap, bot, mx + 0.5, my + 0.5).gather).toBe(true);

    // Next to foundry with materials, artifact, and nearby peer -> all ready.
    const foundry = snap.stations.find((station) => station.kind === "foundry")!;
    bot.inventory.mineral = 6;
    bot.inventory.water = 3;
    snap.artifacts = [makeArtifact("art-1", foundry.x, foundry.y)];
    peer.x = foundry.x + 1;
    peer.y = foundry.y;
    const fullReadiness = computeActionReadiness(snap, bot, foundry.x + 0.5, foundry.y + 0.5);
    expect(fullReadiness.build).toBe(true);
    expect(fullReadiness.inspect).toBe(true);
    expect(fullReadiness.repair).toBe(true);
    expect(fullReadiness.speak).toBe(true);
  });

  it("ranks exact ID matches ahead of prefix and substring matches in Quick-Jump search", () => {
    const snap = publicSnapshot(createInitialWorld(260826081, 0), false);
    snap.artifacts = [makeArtifact("T000010-A014", 12, 14)];

    const byId = searchWorldEntities(snap, "A014");
    expect(byId[0]).toMatchObject({ kind: "agent", id: "A014" });

    const byStation = searchWorldEntities(snap, "foundry");
    expect(
      byStation.some((item) => item.kind === "station" && item.title.includes("FOUNDRY")),
    ).toBe(true);

    const byArtifact = searchWorldEntities(snap, "Construct T000010");
    expect(byArtifact[0]).toMatchObject({ kind: "artifact", id: "T000010-A014" });
  });

  it("projects heading-up circular radar blips accurately as the visor rotates", () => {
    const snap = publicSnapshot(createInitialWorld(260826081, 0), false);
    const self = snap.agents[0]!;
    const northPeer = snap.agents[1]!;
    northPeer.x = 40;
    northPeer.y = 30; // 10 tiles due North of (40, 40)
    snap.agents = [self, northPeer];
    snap.artifacts = [];
    snap.stations = [];

    // Facing North (yaw = 0): peer due North should appear straight ahead (rx = 0, ry < 0).
    const poseNorth = { x: 40.5, y: 40.5, altitude: 0, vy: 0, yaw: 0, pitch: 0, speed: 0 };
    const blipsNorth = buildRadarBlips(snap, poseNorth, self.id, 20);
    expect(blipsNorth).toHaveLength(1);
    expect(blipsNorth[0]!.rx).toBeCloseTo(0, 6);
    expect(blipsNorth[0]!.ry).toBeCloseTo(-0.5, 6);

    // Facing East (yaw = -PI/2): peer due North is now directly to the left (rx < 0, ry = 0).
    const poseEast = { ...poseNorth, yaw: -Math.PI / 2 };
    const blipsEast = buildRadarBlips(snap, poseEast, self.id, 20);
    expect(blipsEast[0]!.rx).toBeCloseTo(-0.5, 6);
    expect(blipsEast[0]!.ry).toBeCloseTo(0, 6);
  });

  it("computes bounded storm-synced atmospheric mood and resolves artifact lineages and bot tethers", () => {
    const calm = computeStormAtmosphere(0, 0.1, 0);
    const stormy = computeStormAtmosphere(400, 0.9, 0.8);
    expect(stormy.storminess).toBeGreaterThan(calm.storminess);
    expect(stormy.fogDensity).toBeGreaterThan(calm.fogDensity);
    expect(calm.exposure).toBeGreaterThan(0.5);

    const parent = makeArtifact("root", 10, 10);
    const child = makeArtifact("child", 14, 12, "root");
    const orphan = makeArtifact("orphan", 20, 20, "eroded");
    expect(findArtifactLineagePairs([parent, child, orphan])).toEqual([{ parent, child }]);

    const snap = publicSnapshot(createInitialWorld(260826081, 0), false);
    const bot = snap.agents[0]!;
    bot.mode = "fabricating";
    bot.directive.goal = "build";
    bot.directive.targetMaterial = "mineral";
    const stationTether = selectedAgentTetherTarget(snap, bot);
    expect(stationTether?.kind).toBe("station");
    expect(stationTether?.label).toBe("FOUNDRY");

    bot.mode = "maintaining";
    bot.directive.goal = "maintain";
    snap.artifacts = [makeArtifact("near", bot.x + 2, bot.y + 1)];
    const artTether = selectedAgentTetherTarget(snap, bot);
    expect(artTether?.kind).toBe("artifact");
    expect(artTether?.label).toBe("Construct near");
  });
});
