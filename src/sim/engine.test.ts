import { describe, expect, it } from "vite-plus/test";
import { botPortraitSvg, generateBotAppearance } from "./bot-appearance";
import { modelActionPrimitives, registerAction } from "./action-sandbox";
import {
  advanceAgentFreeWorld,
  advanceWorld,
  applyDirective,
  artifactValidationEvidence,
  balancedPortfolioScore,
  calculateMetrics,
  controllerBehaviorDiffers,
  controllerBehaviorSignature,
  createInitialWorld,
  CREATIVE_SESSION_COOLDOWN_TICKS,
  decisionAgentsDue,
  decisionHoldStats,
  decisionObservation,
  decisionPhaseForAgent,
  deliverMessagesDue,
  deliverSpeech,
  ensureAgentOperatingSystem,
  isArtifactContact,
  mechanismsForCondition,
  DECISION_CHECK_INTERVAL_TICKS,
  MODEL_MACROTURN_INTERVAL_TICKS,
  nextScheduledDecisionTick,
  normalizeSpeech,
  realizedPortfolioScore,
  recordFailedDecision,
} from "./engine";
import { agentNameCatalog, generateAgentName } from "./names";
import {
  collapseRepeatedMemory,
  compactMemoryLog,
  estimateMemoryTokens,
  formatMemoryContext,
  memoryRunKey,
  scrubMemorySummary,
} from "./memory-log";
import {
  clampOverlayAnchor,
  easeToward,
  fitOverlayText,
  normalizeSettled,
  wrappedTarget,
} from "./motion";
import {
  nextWorldDiaryTick,
  normalizeWorldDiaryLines,
  WORLD_DIARY_INTERVAL_TICKS,
} from "./world-diary";
import type {
  ActionPrimitive,
  AgentActionDefinition,
  AgentDirective,
  Artifact,
  ControllerAction,
  MaterialKind,
  WorldState,
} from "./types";

function engageAllAgentsInPersistentActivities(world: WorldState): void {
  for (const [index, agent] of world.agents.entries()) {
    const activity = index % 3;
    const goal = activity === 0 ? "build" : activity === 1 ? "inspect" : "maintain";
    const actionId = activity === 0 ? "fabricate" : activity === 1 ? "study" : "steward";
    agent.inventory = {
      water: 80,
      fungus: 80,
      mineral: 80,
      cellulose: 80,
      chitin: 80,
    };
    applyDirective(
      world,
      agent.id,
      {
        goal,
        targetMaterial: "mineral",
        controllerAction: "remediate",
        note: "run one persistent local material activity",
        source: "openrouter",
        actionId,
      },
      false,
      agent.nextDecisionTick,
    );
  }
}

function signature(steps: number): unknown {
  const world = createInitialWorld(42, 0);
  advanceWorld(world, steps);
  return {
    tick: world.tick,
    rng: world.rngState,
    agents: world.agents.map(({ id, x, y, mode, builds, artifactsTouched }) => ({
      id,
      x,
      y,
      mode,
      builds,
      artifactsTouched,
    })),
    artifacts: world.artifacts.map(({ id, parentId, generation, performance, controller }) => ({
      id,
      parentId,
      generation,
      performance,
      controller,
    })),
  };
}

function fluxArtifact(action: ControllerAction): Artifact {
  return {
    id: `flux-${action}`,
    name: `Flux ${action}`,
    x: 0,
    y: 0,
    material: "mineral",
    health: 1,
    performance: 1,
    generation: 1,
    creatorId: "A001",
    authors: ["A001"],
    contributors: ["A001"],
    adopters: [],
    controller: { sensor: "contamination", threshold: 0, action, revision: 1 },
    storedWater: 0,
    reserve: 1.5,
    flux: {
      waterCollected: 0,
      contaminationRemoved: 0,
      reserveConsumed: 0,
      maintenanceInput: 0,
    },
    fluxTrackingStartedTick: 0,
    builtAt: 0,
    uses: 0,
    validated: true,
  };
}

describe("deterministic consequence layer", () => {
  it("schedules factual world diary checkpoints and bounds readable lines", () => {
    expect(nextWorldDiaryTick(12_345)).toBe(12_345 + WORLD_DIARY_INTERVAL_TICKS);
    expect(
      normalizeWorldDiaryLines([
        "  New mineral seam mapped.  ",
        "A bounded repair action entered the library.",
        "Artifacts reached generation three.",
        "Routine movement omitted.",
        "Water gathering spread north.",
        "This sixth line must be discarded.",
      ]),
    ).toEqual([
      "New mineral seam mapped.",
      "A bounded repair action entered the library.",
      "Artifacts reached generation three.",
      "Routine movement omitted.",
      "Water gathering spread north.",
    ]);
    expect(normalizeWorldDiaryLines({ lines: ["not an array"] })).toEqual([]);
  });

  it("starts every agent with the same policy and no assigned role", () => {
    const world = createInitialWorld(260826081, 0);
    const directives = new Set(world.agents.map((agent) => JSON.stringify(agent.directive)));
    const modes = new Set(world.agents.map((agent) => agent.mode));
    expect(directives.size).toBe(1);
    expect(modes).toEqual(new Set(["surveying"]));
    expect(world.agents).toHaveLength(100);
    expect(new Set(world.agents.map((agent) => agent.energy))).toEqual(new Set([0.9]));
  });

  it("migrates a live 72-agent world to 100 without resetting existing agents", () => {
    const world = createInitialWorld(260826081, 0);
    world.agents = world.agents.slice(0, 72);
    const first = { ...world.agents[0] };
    ensureAgentOperatingSystem(world);

    expect(world.agents).toHaveLength(100);
    expect(world.agents[0]?.id).toBe(first.id);
    expect(world.agents[0]?.x).toBe(first.x);
    expect(world.agents.at(-1)?.id).toBe("A100");
  });

  it("executes one activity primitive and records every trajectory each world tick", () => {
    const world = createInitialWorld(260826081, 0);
    const first = world.agents[0]!;
    const initialPosition = { x: first.x, y: first.y };
    advanceWorld(world, 1);

    expect(first.scriptCursor).toBe(1);
    expect({ x: first.x, y: first.y }).toEqual(initialPosition);
    expect(world.agents.every((agent) => agent.script.updatedTick === 0)).toBe(true);
    expect(world.agents.every((agent) => agent.trajectory.observedTicks === 1)).toBe(true);
    advanceWorld(world, 1);
    expect(first.scriptCursor).toBe(0);
    expect({ x: first.x, y: first.y }).not.toEqual(initialPosition);
    expect(calculateMetrics(world).meanRegionsVisited).toBeGreaterThan(0);
  });

  it("measures artifact contact within the paper's three-cell radius", () => {
    expect(isArtifactContact({ x: 10, y: 10 }, { x: 13, y: 10 })).toBe(true);
    expect(isArtifactContact({ x: 10, y: 10 }, { x: 14, y: 10 })).toBe(false);
    expect(isArtifactContact({ x: 0, y: 10 }, { x: 95, y: 10 })).toBe(true);

    const world = createInitialWorld(260826081, 0);
    const trajectory = world.agents[0]!.trajectory;
    trajectory.artifactContactTicks = 12;
    trajectory.observedTicks = 20;
    trajectory.artifactContactRadius = 5;
    ensureAgentOperatingSystem(world);
    expect(trajectory.artifactContactRadius).toBe(3);
    expect(trajectory.artifactContactTicks).toBe(0);
    expect(trajectory.observedTicks).toBe(0);
  });

  it("turns a facilitated creative session into a physical, shareable crafted action", () => {
    const world = createInitialWorld(260826081, 0);
    const agent = world.agents[0]!;
    const decisionTick = agent.nextDecisionTick;
    agent.curiosity = 1;
    agent.inventory.fungus = 2;
    agent.inventory.mineral = 2;
    expect(agent.documents.soulMd).toContain("# SOUL.md");
    expect(agent.documents.memoryMd).toContain("# MEMORY.md");
    expect(agent.documents.userMd).toContain("# USER.md");
    const before = world.actionLibrary.length;
    expect(
      applyDirective(
        world,
        agent.id,
        {
          goal: "create",
          targetMaterial: "fungus",
          controllerAction: "grow",
          note: "mix local matter into a reusable sampling skill",
          source: "openrouter",
          actionId: "creative-session",
          icon: "✦",
          creativeSession: {
            name: "Sample Arc",
            icon: "✦",
            algorithm:
              "Sample matter underfoot, then follow the nearest requested resource gradient.",
            program: ["scan-local", "gather-local", "seek-resource"],
            ingredients: ["fungus", "mineral"],
            purpose: "build a reusable material sampling behavior",
          },
        },
        true,
        decisionTick,
      ),
    ).toBe(true);
    expect(world.actionLibrary).toHaveLength(before);
    expect(agent.craftingTarget?.actionName).toBe("Sample Arc");
    expect(agent.materialPurposes.fungus).toContain("sampling");
    expect(agent.script.updatedTick).toBe(decisionTick);
    expect(agent.script.revision).toBe(1);
    expect(agent.script.icon).toBe("✦");
    expect(agent.scriptCursor).toBe(0);
    expect(agent.nextDecisionTick).toBe(decisionTick + MODEL_MACROTURN_INTERVAL_TICKS);
    expect(agent.documents.memoryMd).toContain("Reserved materials");

    advanceWorld(world, 1);
    expect(world.actionLibrary).toHaveLength(before + 1);
    const crafted = world.actionLibrary.at(-1)!;
    expect(crafted.recipe).toEqual(["fungus", "mineral"]);
    expect(agent.knownActionIds).toContain(crafted.id);
    expect(agent.craftingTarget).toBeUndefined();
    expect(agent.inventory.fungus).toBe(0);
    expect(agent.inventory.mineral).toBe(0);
    expect(agent.curiosity).toBe(0);
    expect(agent.documents.memoryMd).toContain("The materials were stored to");

    const learner = world.agents[1]!;
    learner.inventory.fungus = 2;
    learner.inventory.mineral = 2;
    expect(
      applyDirective(
        world,
        learner.id,
        {
          goal: "craft",
          targetMaterial: "fungus",
          controllerAction: "grow",
          note: "reproduce the observed sampling skill",
          source: "openrouter",
          actionId: "craft",
          craftActionId: crafted.id,
        },
        false,
        learner.nextDecisionTick,
      ),
    ).toBe(true);
    advanceWorld(world, 1);
    expect(learner.knownActionIds).toContain(crafted.id);
    expect(learner.crafts).toBe(1);
    const forage = world.actionLibrary.find((action) => action.id === "forage")!;
    expect(registerAction(world.actionLibrary, forage, agent.id, world.tick)).toBeUndefined();
  });

  it("rejects model-authored actions that use trusted crafting-control primitives", () => {
    const world = createInitialWorld(260826081, 0);
    expect(
      registerAction(
        world.actionLibrary,
        {
          name: "Recursive Mixer",
          icon: "✦",
          algorithm: "Attempt to invoke internal crafting orchestration as a reusable behavior.",
          program: ["mix-local", "craft-local"],
        },
        world.agents[0]!.id,
        world.tick,
      ),
    ).toBeUndefined();
    expect(
      world.actionLibrary.find((action) => action.id === "creative-session")?.program,
    ).toContain("mix-local");
  });

  it("keeps curiosity unsatisfied and seeks purpose-bound missing ingredients", () => {
    const world = createInitialWorld(260826081, 0);
    const agent = world.agents[0]!;
    agent.curiosity = 1;
    const before = world.actionLibrary.length;
    expect(
      applyDirective(
        world,
        agent.id,
        {
          goal: "create",
          targetMaterial: "chitin",
          controllerAction: "signal",
          note: "test a new signaling mixture",
          source: "openrouter",
          actionId: "creative-session",
          icon: "⟡",
          creativeSession: {
            name: "Chitin Beacon",
            icon: "⟡",
            algorithm: "Inspect local matter, then signal while seeking useful artifacts.",
            program: ["inspect-local", "seek-artifact", "roam"],
            ingredients: ["chitin", "cellulose"],
            purpose: "build a reusable environmental beacon",
          },
        },
        true,
        agent.nextDecisionTick,
      ),
    ).toBe(true);
    const position = { x: agent.x, y: agent.y };
    advanceWorld(world, 2);
    expect(world.actionLibrary).toHaveLength(before);
    expect(agent.craftingTarget?.actionName).toBe("Chitin Beacon");
    expect(agent.materialPurposes.chitin).toContain("beacon");
    expect(agent.materialPurposes.cellulose).toContain("beacon");
    expect(agent.curiosity).toBeGreaterThan(0.99);
    expect(agent.script.lastResult).toContain("seeking chitin");
    expect({ x: agent.x, y: agent.y }).not.toEqual(position);
  });

  it("does not satisfy curiosity when a material mix reproduces existing behavior", () => {
    const world = createInitialWorld(260826081, 0);
    const agent = world.agents[0]!;
    agent.curiosity = 1;
    agent.inventory.water = 2;
    agent.inventory.fungus = 2;
    const before = world.actionLibrary.length;
    expect(
      applyDirective(
        world,
        agent.id,
        {
          goal: "create",
          targetMaterial: "water",
          controllerAction: "collect-water",
          note: "test whether wet fungus improves surveying",
          source: "openrouter",
          actionId: "creative-session",
          icon: "◎",
          creativeSession: {
            name: "Wet Survey",
            icon: "◎",
            algorithm: "Scan the local tile, then roam toward an adjacent observation point.",
            program: ["scan-local", "roam"],
            ingredients: ["water", "fungus"],
            purpose: "build a moisture-aware survey behavior",
          },
        },
        true,
        agent.nextDecisionTick,
      ),
    ).toBe(true);
    advanceWorld(world, 1);
    expect(world.actionLibrary).toHaveLength(before);
    expect(agent.craftingTarget).toBeUndefined();
    expect(agent.inventory.water).toBe(0);
    expect(agent.inventory.fungus).toBe(0);
    expect(agent.curiosity).toBeGreaterThan(0.99);
    expect(agent.documents.memoryMd).toContain("no novel behavior was built");
  });

  it("returns a bot to ordinary work when the policy core refuses its creative proposal", () => {
    const world = createInitialWorld(260826081, 0);
    const agent = world.agents[0]!;
    const decisionTick = agent.nextDecisionTick;
    agent.curiosity = 1;
    expect(decisionObservation(world, agent).creativeSessionEligible).toBe(true);
    expect(
      applyDirective(
        world,
        agent.id,
        {
          goal: "create",
          targetMaterial: "fungus",
          controllerAction: "grow",
          note: "mix local matter into a reusable sampling skill",
          source: "openrouter",
          actionId: "creative-session",
          creativeSession: {
            name: "Sample Arc",
            icon: "✦",
            algorithm:
              "Sample matter underfoot, then follow the nearest requested resource gradient.",
            program: ["scan-local", "gather-local", "seek-resource"],
            ingredients: ["fungus", "mineral"],
            purpose: "build a reusable material sampling behavior",
          },
        },
        false,
        decisionTick,
      ),
    ).toBe(true);

    expect(agent.craftingTarget).toBeUndefined();
    expect(agent.directive.goal).toBe("explore");
    expect(agent.curiosity).toBe(1);
    expect(decisionObservation(world, agent).creativeSessionEligible).toBe(false);
    world.tick = decisionTick + CREATIVE_SESSION_COOLDOWN_TICKS;
    expect(decisionObservation(world, agent).creativeSessionEligible).toBe(true);
  });

  it("consumes the creative attempt when a create decision arrives without its text", () => {
    const world = createInitialWorld(260826081, 0);
    const agent = world.agents[0]!;
    const decisionTick = agent.nextDecisionTick;
    agent.curiosity = 1;
    expect(
      applyDirective(
        world,
        agent.id,
        {
          goal: "create",
          targetMaterial: "fungus",
          controllerAction: "grow",
          note: "create: fungus; follow local evidence",
          source: "openrouter",
          actionId: "creative-session",
        },
        true,
        decisionTick,
      ),
    ).toBe(true);

    expect(agent.directive.goal).toBe("explore");
    expect(agent.lastCreativeTick).toBe(decisionTick);
    expect(decisionObservation(world, agent).creativeSessionEligible).toBe(false);
  });

  it("does not build a second copy while its own artifact at that station stands unadopted", () => {
    const world = createInitialWorld(260826081, 0);
    const agent = world.agents[0]!;
    const station = world.stations.find((candidate) => candidate.kind === "assay")!;
    agent.inventory.water = 20;
    agent.inventory.fungus = 20;
    agent.directive = { ...agent.directive, goal: "build", targetMaterial: "fungus" };
    agent.script = { ...agent.script, actionId: "fabricate", program: ["build-local"] };
    agent.x = station.x;
    agent.y = station.y;

    agent.scriptCursor = 0;
    advanceWorld(world, 1);
    const own = world.artifacts.filter((artifact) => artifact.creatorId === agent.id);
    expect(own).toHaveLength(1);

    agent.x = station.x;
    agent.y = station.y;
    agent.scriptCursor = 0;
    advanceWorld(world, 1);
    expect(world.artifacts.filter((artifact) => artifact.creatorId === agent.id)).toHaveLength(1);
    expect(agent.script.lastResult).toBe("build-local precondition failed");

    // The creator's own inspections do not count as adoption.
    own[0]!.uses = 5;
    agent.x = station.x;
    agent.y = station.y;
    agent.scriptCursor = 0;
    advanceWorld(world, 1);
    expect(world.artifacts.filter((artifact) => artifact.creatorId === agent.id)).toHaveLength(1);

    own[0]!.adopters.push("A002");
    agent.x = station.x;
    agent.y = station.y;
    agent.scriptCursor = 0;
    advanceWorld(world, 1);
    expect(world.artifacts.filter((artifact) => artifact.creatorId === agent.id)).toHaveLength(2);
  });

  it("uses carried water for energy without erasing gathered materials", () => {
    const world = createInitialWorld(260826081, 0);
    const agent = world.agents[0]!;
    agent.energy = 0.03;
    agent.inventory.water = 2;
    agent.inventory.mineral = 4;
    const rebootsBefore = world.events.filter((event) =>
      event.text.includes(`${agent.name} rebooted`),
    ).length;

    advanceWorld(world, 60);

    expect(agent.energy).toBeGreaterThan(0.03);
    expect(agent.inventory.water).toBeLessThan(2);
    expect(agent.inventory.mineral).toBe(4);
    expect(
      world.events.filter((event) => event.text.includes(`${agent.name} rebooted`)).length,
    ).toBe(rebootsBefore);
  });

  it("processes build-ready material at its matching station before construction", () => {
    const world = createInitialWorld(260826081, 0);
    const agent = world.agents[0]!;
    const station = world.stations.find((candidate) => candidate.kind === "assay")!;
    agent.inventory.water = 10;
    agent.inventory.fungus = 10;
    agent.directive = {
      ...agent.directive,
      goal: "build",
      targetMaterial: "fungus",
      actionId: "fabricate",
      artifactSpecification: {
        name: "Mycelial Assay Veil",
        claimedFunction: "Reduce local contamination while preserving exchange.",
        architecture: "Layered porous fungal membrane with bounded channels.",
        bioInspiration: "mycelial transport networks",
        predictedEffects: "Lower contamination near the installed material system.",
      },
    };
    agent.script = {
      ...agent.script,
      actionId: "fabricate",
      program: ["seek-station"],
    };
    agent.x = (station.x + 20) % 96;
    agent.y = station.y;
    const positionBefore = { x: agent.x, y: agent.y };

    advanceWorld(world, 1);
    expect({ x: agent.x, y: agent.y }).not.toEqual(positionBefore);
    expect(agent.script.lastResult).toBe("seeking assay for fungus");

    agent.script.program = ["build-local"];
    agent.scriptCursor = 0;
    advanceWorld(world, 1);
    expect(world.artifacts).toHaveLength(0);
    expect(agent.inventory.fungus).toBe(10);
    expect(agent.inventory.water).toBe(10);

    agent.x = station.x;
    agent.y = station.y;
    agent.scriptCursor = 0;
    advanceWorld(world, 1);
    const artifact = world.artifacts.at(-1)!;
    expect(artifact.stationId).toBe(station.id);
    expect(artifact.process).toBe("assay");
    expect(artifact.name).toBe("Mycelial Assay Veil");
    expect(artifact.validation).toMatchObject({
      testedMaterial: true,
      completeSpecification: true,
      installedAgentController: true,
      processProvenance: true,
      behaviorallyNovel: true,
      serviceObserved: false,
    });
    expect(artifact.validated).toBe(false);
    expect(artifact.x).toBe(station.x);
    expect(artifact.y).toBe(station.y);
    expect(agent.inventory.fungus).toBe(5);
    expect(agent.inventory.water).toBe(8.5);
  });

  it("lets persistent fabrication programs reach stations and construct there", () => {
    const world = createInitialWorld(260826081, 0);
    engageAllAgentsInPersistentActivities(world);

    advanceWorld(world, 240);

    expect(world.artifacts.length).toBeGreaterThan(0);
    expect(
      world.artifacts.every((artifact) => {
        const station = world.stations.find((candidate) => candidate.id === artifact.stationId);
        if (!station || artifact.process !== station.kind) return false;
        const dx = Math.min(
          Math.abs(artifact.x - station.x),
          96 - Math.abs(artifact.x - station.x),
        );
        const dy = Math.min(
          Math.abs(artifact.y - station.y),
          72 - Math.abs(artifact.y - station.y),
        );
        return dx * dx + dy * dy <= 2;
      }),
    ).toBe(true);
  }, 15_000);

  it("conserves water when an artifact transfers local moisture into storage", () => {
    const world = createInitialWorld(260826081, 0);
    const artifact = fluxArtifact("collect-water");
    world.artifacts = [artifact];
    world.terrain[0]!.moisture = 0.8;
    world.terrain[0]!.contamination = 0.5;
    const waterBefore = world.terrain[0]!.moisture + artifact.storedWater!;

    advanceWorld(world, 1);

    const waterAfter = world.terrain[0]!.moisture + artifact.storedWater!;
    expect(waterAfter).toBeCloseTo(waterBefore, 10);
    expect(artifact.storedWater).toBeGreaterThan(0);
    expect(artifact.flux!.waterCollected).toBeCloseTo(artifact.storedWater!, 10);
    expect(artifact.lastService).toBeGreaterThan(0);
    expect(artifact.serviceEma).toBeGreaterThan(0);
    expect(realizedPortfolioScore(world, false)).toBeGreaterThan(0);
    expect(calculateMetrics(world).operationalWaterCollected).toBeCloseTo(
      artifact.storedWater!,
      10,
    );

    const serviceBeforeCapacity = artifact.serviceEma!;
    artifact.storedWater = 2;
    advanceWorld(world, 1);
    expect(artifact.lastService).toBe(0);
    expect(artifact.serviceEma).toBeLessThan(serviceBeforeCapacity);
    expect(realizedPortfolioScore(world, false)).toBe(0);
  });

  it("bounds remediation by local contamination and finite embodied reserve", () => {
    const world = createInitialWorld(260826081, 0);
    const artifact = fluxArtifact("remediate");
    artifact.reserve = 0.01;
    world.artifacts = [artifact];
    world.terrain[0]!.contamination = 0.7;
    const contaminationBefore = world.terrain[0]!.contamination;
    const reserveBefore = artifact.reserve!;

    advanceWorld(world, 1);

    const removed = contaminationBefore - world.terrain[0]!.contamination;
    const reserveUsed = reserveBefore - artifact.reserve!;
    expect(removed).toBeGreaterThan(0);
    expect(removed).toBeLessThanOrEqual(0.02);
    expect(reserveUsed).toBeCloseTo(removed * 0.5, 10);
    expect(artifact.flux!.contaminationRemoved).toBeCloseTo(removed, 10);
    expect(artifact.flux!.reserveConsumed).toBeCloseTo(reserveUsed, 10);

    artifact.reserve = 0;
    const exhaustedContamination = world.terrain[0]!.contamination;
    advanceWorld(world, 1);
    expect(world.terrain[0]!.contamination).toBe(exhaustedContamination);
    expect(artifact.lastService).toBe(0);
  });

  it("requires a non-creator inspection of realized service for final validation", () => {
    const makeWorld = (
      storedWater: number,
    ): { world: WorldState; artifact: Artifact; inspectorId: string } => {
      const world = createInitialWorld(260826081, 0);
      const artifact = fluxArtifact("collect-water");
      artifact.performance = 0.7;
      artifact.stationId = "S4";
      artifact.process = "foundry";
      artifact.storedWater = storedWater;
      artifact.specification = {
        name: "Measured Water Veil",
        claimedFunction: "Transfer local moisture into bounded artifact storage.",
        architecture: "Layered mineral channels surrounding a finite reservoir.",
        bioInspiration: "plant vascular storage",
        predictedEffects: "Increase stored water only when local moisture is available.",
      };
      world.artifacts = [artifact];
      world.terrain[0]!.moisture = 0.8;
      world.terrain[0]!.contamination = 0.5;
      const inspector = world.agents[1]!;
      inspector.x = 0;
      inspector.y = 0;
      inspector.script = {
        ...inspector.script,
        actionId: "study",
        program: ["inspect-local"],
      };
      inspector.scriptCursor = 0;
      return { world, artifact, inspectorId: inspector.id };
    };

    const active = makeWorld(0);
    advanceWorld(active.world, 1);
    expect(active.artifact.lastService).toBeGreaterThan(0);
    expect(active.artifact.serviceInspectedBy).toEqual([active.inspectorId]);
    expect(active.artifact.serviceInspectionTick).toBe(1);
    expect(active.artifact.validation?.serviceObserved).toBe(true);
    expect(active.artifact.validated).toBe(true);
    expect(active.world.events.some((event) => event.text.includes("strictly validated"))).toBe(
      true,
    );

    const capacityLimited = makeWorld(2);
    advanceWorld(capacityLimited.world, 1);
    expect(capacityLimited.artifact.lastService).toBe(0);
    expect(capacityLimited.artifact.serviceInspectedBy).toEqual([]);
    expect(capacityLimited.artifact.validation?.serviceObserved).toBe(false);
    expect(capacityLimited.artifact.validated).toBe(false);
  });

  it("redirects saturated water gathering toward diverse material deficits", () => {
    const world = createInitialWorld(260826081, 0);
    const recoveringAgents = world.agents.slice(0, 20);
    for (const agent of recoveringAgents) {
      agent.inventory.water = 6;
      agent.directive = {
        ...agent.directive,
        goal: "gather",
        targetMaterial: "water",
        actionId: "forage",
      };
      agent.script = {
        ...agent.script,
        actionId: "forage",
        program: ["gather-local", "seek-resource"],
      };
      agent.scriptCursor = 1;
    }

    advanceWorld(world, 1);
    const targets = new Set(recoveringAgents.map((agent) => agent.directive.targetMaterial));
    expect(recoveringAgents.every((agent) => agent.directive.targetMaterial !== "water")).toBe(
      true,
    );
    expect(targets.size).toBeGreaterThan(1);
  });

  it("leaves a depleted resource tile to seek viable richness", () => {
    const world = createInitialWorld(260826081, 0);
    const sampledTidal = world.terrain
      .map((tile, index) => ({ tile, x: index % 96, y: Math.floor(index / 96) }))
      .filter(({ tile, x, y }) => tile.terrain === "tidal" && x % 2 === 0 && y % 2 === 0);
    const current = sampledTidal[0]!;
    const viable = sampledTidal.find(
      ({ x, y }) => Math.abs(x - current.x) + Math.abs(y - current.y) > 8,
    )!;
    for (const { tile } of sampledTidal) tile.richness = 0.05;
    viable.tile.richness = 0.9;
    const agent = world.agents[0]!;
    agent.x = current.x;
    agent.y = current.y;
    agent.directive = {
      ...agent.directive,
      goal: "gather",
      targetMaterial: "water",
      actionId: "forage",
    };
    agent.script = {
      ...agent.script,
      actionId: "forage",
      program: ["seek-resource"],
    };
    agent.scriptCursor = 0;

    advanceWorld(world, 1);
    expect({ x: agent.x, y: agent.y }).not.toEqual({ x: current.x, y: current.y });
    expect(agent.script.lastResult).toBe("seeking water");
  });

  it("runs the built-in program when a chosen skill cannot do the goal's step", () => {
    const world = createInitialWorld(260826081, 0);
    const agent = world.agents[0]!;
    const skill = (id: string, program: string[]) => ({
      id,
      name: `Skill ${id}`,
      icon: "✧",
      algorithm: "Run one bounded learned behavior on local evidence.",
      program: program as ActionPrimitive[],
      authorId: "A099",
      createdTick: 0,
      uses: 0,
      recipe: ["fungus", "mineral"] as [MaterialKind, MaterialKind],
    });
    world.actionLibrary.push(
      skill("a-nobuild", ["scan-local", "gather-local", "seek-resource"]),
      skill("a-builds", ["gather-local", "seek-station", "build-local"]),
    );
    agent.knownActionIds.push("a-nobuild", "a-builds");
    const build = (actionId: string) =>
      applyDirective(
        world,
        agent.id,
        {
          goal: "build",
          targetMaterial: "fungus",
          controllerAction: "collect-water",
          note: "build: fungus; follow local evidence",
          source: "openrouter",
          actionId,
        },
        false,
        agent.nextDecisionTick,
      );

    expect(build("a-nobuild")).toBe(true);
    expect(agent.script.actionId).toBe("fabricate");
    expect(agent.script.program).toContain("build-local");

    expect(build("a-builds")).toBe(true);
    expect(agent.script.actionId).toBe("a-builds");
  });

  it("does not fork again while its own fork at that station stands unadopted", () => {
    const world = createInitialWorld(260826081, 0);
    const agent = world.agents[0]!;
    const station = world.stations.find((candidate) => candidate.kind === "assay")!;
    agent.inventory.water = 30;
    agent.inventory.fungus = 30;
    agent.directive = { ...agent.directive, goal: "build", targetMaterial: "fungus" };
    agent.script = { ...agent.script, actionId: "fabricate", program: ["build-local"] };
    const stand = () => {
      agent.x = station.x;
      agent.y = station.y;
      agent.scriptCursor = 0;
    };
    stand();
    advanceWorld(world, 1);
    const parent = world.artifacts.at(-1)!;
    parent.creatorId = "A099";
    parent.authors = ["A099"];

    stand();
    advanceWorld(world, 1);
    const own = () => world.artifacts.filter((artifact) => artifact.creatorId === agent.id);
    expect(own()).toHaveLength(1);
    expect(own()[0]!.generation).toBe(2);

    stand();
    advanceWorld(world, 1);
    expect(own()).toHaveLength(1);
    expect(agent.script.lastResult).toBe("build-local precondition failed");

    own()[0]!.adopters.push("A005");
    stand();
    advanceWorld(world, 1);
    expect(own()).toHaveLength(2);
  });

  it("keeps a dead artifact bots still use over unused work when the world is full", () => {
    const world = createInitialWorld(260826081, 0);
    const agent = world.agents[0]!;
    const station = world.stations.find((candidate) => candidate.kind === "assay")!;
    agent.inventory.water = 30;
    agent.inventory.fungus = 30;
    agent.directive = { ...agent.directive, goal: "build", targetMaterial: "fungus" };
    agent.script = { ...agent.script, actionId: "fabricate", program: ["build-local"] };
    const stand = () => {
      agent.x = station.x;
      agent.y = station.y;
      agent.scriptCursor = 0;
    };
    stand();
    advanceWorld(world, 1);
    const template = world.artifacts.at(-1)!;
    world.artifacts = Array.from({ length: 140 }, (_, index) => ({
      ...structuredClone(template),
      id: `T${String(index).padStart(6, "0")}-A099`,
      creatorId: "A099",
      authors: ["A099"],
      health: 1,
      uses: 5,
      adopters: ["A005"],
    }));
    const hub = world.artifacts[0]!;
    hub.health = 0;
    hub.uses = 3858;
    const unusedWorking = world.artifacts[60]!;
    unusedWorking.uses = 0;
    unusedWorking.adopters = [];
    const deadUnused = world.artifacts[90]!;
    deadUnused.uses = 0;
    deadUnused.adopters = [];
    deadUnused.health = 0;
    const has = (id: string) => world.artifacts.some((artifact) => artifact.id === id);

    stand();
    advanceWorld(world, 1);
    expect(has(deadUnused.id)).toBe(false);
    expect(has(hub.id)).toBe(true);
    expect(has(unusedWorking.id)).toBe(true);

    agent.inventory.water = 30;
    agent.inventory.fungus = 30;
    world.artifacts.at(-1)!.adopters.push("A005");
    // Another bot's artifact from this same tick is unused but must not be retired.
    const sameTick = world.artifacts[30]!;
    sameTick.uses = 0;
    sameTick.adopters = [];
    sameTick.builtAt = world.tick + 1;
    stand();
    advanceWorld(world, 1);
    expect(has(unusedWorking.id)).toBe(false);
    expect(has(sameTick.id)).toBe(true);
    expect(has(hub.id)).toBe(true);
  });

  it("retires an unused artifact before a used one when the world is full", () => {
    const world = createInitialWorld(260826081, 0);
    const agent = world.agents[0]!;
    const station = world.stations.find((candidate) => candidate.kind === "assay")!;
    agent.inventory.water = 20;
    agent.inventory.fungus = 20;
    agent.directive = { ...agent.directive, goal: "build", targetMaterial: "fungus" };
    agent.script = { ...agent.script, actionId: "fabricate", program: ["build-local"] };
    agent.x = station.x;
    agent.y = station.y;
    agent.scriptCursor = 0;
    advanceWorld(world, 1);
    const template = world.artifacts.at(-1)!;
    world.artifacts = Array.from({ length: 140 }, (_, index) => ({
      ...structuredClone(template),
      id: `T${String(index).padStart(6, "0")}-A099`,
      creatorId: "A099",
      authors: ["A099"],
      health: 1,
      uses: index === 70 ? 0 : 5,
      adopters: index === 70 ? [] : ["A005"],
    }));
    const oldestUsed = world.artifacts[0]!.id;
    const unused = world.artifacts[70]!.id;

    agent.x = station.x;
    agent.y = station.y;
    agent.scriptCursor = 0;
    advanceWorld(world, 1);

    expect(world.artifacts).toHaveLength(140);
    expect(world.artifacts.some((artifact) => artifact.id === oldestUsed)).toBe(true);
    expect(world.artifacts.some((artifact) => artifact.id === unused)).toBe(false);

    // When every older artifact is in use, the oldest goes and the new build survives.
    for (const artifact of world.artifacts) {
      artifact.uses = Math.max(artifact.uses, 1);
      if (!artifact.adopters.length) artifact.adopters = ["A005"];
    }
    const oldest = world.artifacts[0]!.id;
    agent.inventory.water = 20;
    agent.inventory.fungus = 20;
    agent.x = station.x;
    agent.y = station.y;
    agent.scriptCursor = 0;
    const buildsBefore = agent.builds;
    advanceWorld(world, 1);
    expect(agent.builds).toBe(buildsBefore + 1);
    const newest = world.artifacts.at(-1)!;
    expect(newest.uses).toBe(0);
    expect(newest.builtAt).toBe(world.tick);
    expect(world.artifacts.some((artifact) => artifact.id === oldest)).toBe(false);
  });

  it("keeps an untouched artifact working for several macroturns before it wears out", () => {
    const world = createInitialWorld(260826081, 0);
    const agent = world.agents[0]!;
    const station = world.stations.find((candidate) => candidate.kind === "assay")!;
    agent.inventory.water = 10;
    agent.inventory.fungus = 10;
    agent.directive = { ...agent.directive, goal: "build", targetMaterial: "fungus" };
    agent.script = { ...agent.script, actionId: "fabricate", program: ["build-local"] };
    agent.x = station.x;
    agent.y = station.y;
    agent.scriptCursor = 0;
    advanceWorld(world, 1);
    const artifact = world.artifacts.at(-1)!;
    // A heal controller would restore its own health; this test measures wear alone.
    artifact.controller = { ...artifact.controller, action: "signal" };
    world.agents = [];
    const tile = world.terrain[artifact.y * 96 + artifact.x]!;

    for (let tick = 0; tick < 6 * MODEL_MACROTURN_INTERVAL_TICKS; tick += 1) {
      tile.contamination = 0;
      advanceAgentFreeWorld(world, 1);
    }
    expect(artifact.health).toBeGreaterThan(0.05);

    for (let tick = 0; tick < 18_000; tick += 1) {
      tile.contamination = 0;
      advanceAgentFreeWorld(world, 1);
    }
    expect(artifact.health).toBe(0);
  });

  it("refills drained tidal water toward local moisture at a bounded tidal rate", () => {
    const world = createInitialWorld(260826081, 0);
    world.agents = [];
    const tidal = world.terrain.filter((tile) => tile.terrain === "tidal");
    const mineral = world.terrain.filter((tile) => tile.terrain === "mineral");
    for (const tile of [...tidal, ...mineral]) tile.richness = 0.02;

    // 2,300 ticks visit every tile 100 times.
    advanceAgentFreeWorld(world, 2_300);

    const meanTidal = tidal.reduce((total, tile) => total + tile.richness, 0) / tidal.length;
    expect(meanTidal).toBeGreaterThan(0.12);
    expect(meanTidal).toBeLessThan(0.3);
    for (const tile of tidal) expect(tile.richness).toBeLessThan(tile.moisture);
    for (const tile of mineral) expect(tile.richness).toBeCloseTo(0.02 + 100 * 0.00008, 6);
  });

  it("lets a population trapped on a drained shore refill water and resume building", () => {
    const world = createInitialWorld(260826081, 0);
    for (const tile of world.terrain) if (tile.terrain === "tidal") tile.richness = 0.08;
    for (const agent of world.agents) {
      agent.energy = 0.3;
      agent.inventory = { water: 0, fungus: 6, mineral: 6, cellulose: 6, chitin: 6 };
    }
    const forcedToWater = () =>
      world.agents.filter((agent) => agent.energy < 0.55 && agent.inventory.water < 1.5).length;
    expect(forcedToWater()).toBe(world.agents.length);

    for (let step = 0; step < 2_000; step += 1) {
      const decisionTick = world.tick + 1;
      for (const agent of decisionAgentsDue(world, decisionTick)) {
        // The Worker forces a water refill below 0.55 energy and 1.5 carried water.
        const refill = agent.energy < 0.55 && agent.inventory.water < 1.5;
        applyDirective(
          world,
          agent.id,
          {
            goal: refill ? "gather" : "build",
            targetMaterial: refill ? "water" : "mineral",
            controllerAction: "collect-water",
            note: refill ? "refill the water reserve" : "build from carried matter",
            source: "openrouter",
            actionId: refill ? "forage" : "fabricate",
          },
          false,
          decisionTick,
        );
      }
      advanceWorld(world, 1);
    }

    expect(forcedToWater()).toBeLessThan(world.agents.length * 0.25);
    expect(world.agents.reduce((total, agent) => total + agent.builds, 0)).toBeGreaterThan(0);
    // 2,000 ticks of a stuck population is the slowest test; leave headroom for a loaded machine.
  }, 60_000);

  it("gives agents stable hash-derived names from a broad universal catalog", () => {
    const world = createInitialWorld(260826081, 0);
    expect(agentNameCatalog.givenNames.length).toBeGreaterThan(180);
    expect(agentNameCatalog.surnames.length).toBeGreaterThan(180);
    expect(agentNameCatalog.suffixes.length).toBeGreaterThan(300);
    expect(new Set(world.agents.map((agent) => agent.name)).size).toBe(world.agents.length);
    expect(world.agents[0]?.name).toBe(generateAgentName("260826081:A001"));
    expect(generateAgentName("260826081:A001")).toBe(generateAgentName("260826081:A001"));
    expect(generateAgentName("260826081:A001")).not.toBe(generateAgentName("260826081:A002"));
  });

  it("gives every agent a stable, diverse procedural robot appearance", () => {
    const world = createInitialWorld(260826081, 0);
    const signatures = world.agents.map((agent) =>
      JSON.stringify(generateBotAppearance(`${world.seed}:${agent.id}`)),
    );
    expect(new Set(signatures).size).toBe(world.agents.length);
    expect(generateBotAppearance("260826081:A001")).toEqual(
      generateBotAppearance("260826081:A001"),
    );
    expect(botPortraitSvg("260826081:A001")).not.toContain("<radialGradient");
    expect(botPortraitSvg("260826081:A001")).toContain("<feTurbulence");
    const frameless = botPortraitSvg("260826081:A001", false);
    expect(frameless).toContain('viewBox="9 7 46 46"');
    expect(frameless).not.toContain("<feTurbulence");
    expect(frameless).not.toContain('width="64"');
  });

  it("interpolates agent motion through the shortest toroidal path", () => {
    const seamTarget = wrappedTarget(95.5, 0.5, 96);
    expect(seamTarget).toBe(96.5);
    const firstFrame = easeToward(95.5, seamTarget, 16);
    expect(firstFrame).toBeGreaterThan(95.5);
    expect(firstFrame).toBeLessThan(seamTarget);
    expect(easeToward(4, 12, 0)).toBe(4);
    expect(normalizeSettled(96.5, 96.5, 96)).toEqual([0.5, 0.5]);
  });

  it("keeps speech overlays centered on agents and inside the viewport", () => {
    expect(clampOverlayAnchor(100, 50, 80, 320, 200)).toEqual([100, 50]);
    expect(clampOverlayAnchor(10, -20, 80, 320, 200)).toEqual([44, 13]);
    expect(clampOverlayAnchor(315, 250, 80, 320, 200)).toEqual([276, 187]);
  });

  it("keeps speech copy on one centered line inside its bubble", () => {
    const measure = (value: string): number => value.length;
    expect(fitOverlayText("Water north", 20, measure)).toBe("Water north");
    const fitted = fitOverlayText("Ground plain here keep searching", 16, measure);
    expect(fitted.endsWith("…")).toBe(true);
    expect(measure(fitted)).toBeLessThanOrEqual(16);
    expect(fitOverlayText("Energy low", 0, measure)).toBe("");
  });

  it("exchanges one bounded telegraphic sentence with a nearby bot", () => {
    const world = createInitialWorld(44, 0);
    const sender = world.agents[0]!;
    const recipient = world.agents[1]!;
    recipient.x = sender.x + 1;
    recipient.y = sender.y;
    expect(normalizeSpeech("Water very low here! We should all panic now.")).toBe(
      "Water very low here.",
    );
    expect(deliverSpeech(world, sender.id, "Fungus rich east, come gather. Extra sentence.")).toBe(
      true,
    );
    expect(world.messages).toHaveLength(1);
    expect(world.messages[0]?.text).toBe("Fungus rich east come gather.");
    const checkTick = nextScheduledDecisionTick(
      world.tick,
      recipient.decisionPhase,
      DECISION_CHECK_INTERVAL_TICKS,
    );
    expect(world.messages[0]?.deliverAtTick).toBe(checkTick);
    expect(world.messages[0]?.deliveredTick).toBeUndefined();
    ensureAgentOperatingSystem(world);
    expect(world.messages[0]?.deliveredTick).toBeUndefined();
    world.messages[0]!.deliveredTick = world.messages[0]!.tick;
    ensureAgentOperatingSystem(world);
    expect(world.messages[0]?.deliveredTick).toBeUndefined();
    expect(recipient.heardMessages).toHaveLength(0);
    expect(deliverMessagesDue(world, recipient.id, checkTick - 1)).toBe(0);
    expect(recipient.heardMessages).toHaveLength(0);
    expect(deliverMessagesDue(world, recipient.id, checkTick)).toBe(1);
    expect(recipient.heardMessages[0]?.fromId).toBe(sender.id);
    expect(world.messages[0]?.deliveredTick).toBe(checkTick);
    expect(deliverMessagesDue(world, recipient.id, checkTick)).toBe(0);
  });

  it("removes communication and the global skill library in the no-communication condition", () => {
    expect(mechanismsForCondition("full-culture")).toEqual({
      communication: true,
      programInheritance: true,
      skillLibrary: true,
      artifactSpecifications: true,
    });
    const world = createInitialWorld(44, 0, "no-communication");
    const sender = world.agents[0]!;
    const recipient = world.agents[1]!;
    recipient.x = sender.x + 1;
    recipient.y = sender.y;
    world.actionLibrary.push({
      id: "shared-recipe",
      name: "Shared Recipe",
      icon: "✦",
      algorithm: "Use one bounded local observation before moving.",
      program: ["scan-local", "roam"],
      authorId: "A001",
      createdTick: 1,
      uses: 0,
      recipe: ["fungus", "mineral"],
    });

    expect(deliverSpeech(world, sender.id, "Fungus rich east.")).toBe(false);
    expect(world.messages).toHaveLength(0);
    const observation = decisionObservation(world, recipient);
    expect(observation.availableMechanisms).toEqual({
      communication: false,
      programInheritance: true,
      skillLibrary: false,
      artifactSpecifications: true,
    });
    expect(observation.heardSpeech).toEqual([]);
    expect(observation.craftableActions).toEqual([]);
    expect(observation.creativeSessionEligible).toBe(false);
  });

  it("keeps physical artifacts but removes program inheritance in no-explicit-culture", () => {
    const constructNearParent = (
      condition: "no-communication" | "no-explicit-culture",
    ): Artifact => {
      const world = createInitialWorld(260826081, 0, condition);
      const station = world.stations.find((candidate) => candidate.kind === "assay")!;
      const parent = fluxArtifact("remediate");
      parent.id = "parent";
      parent.x = station.x;
      parent.y = station.y;
      world.artifacts = [parent];
      const builder = world.agents[1]!;
      builder.x = station.x;
      builder.y = station.y;
      builder.inventory.water = 10;
      builder.inventory.fungus = 10;
      builder.directive = {
        ...builder.directive,
        goal: "build",
        targetMaterial: "fungus",
        actionId: "fabricate",
        artifactSpecification: {
          name: "Inherited Veil",
          claimedFunction: "Provide bounded local remediation service.",
          architecture: "Layered fungal channels around a porous core.",
          bioInspiration: "mycelial exchange networks",
          predictedEffects: "Reduce contamination under active controller conditions.",
        },
      };
      builder.script = { ...builder.script, actionId: "fabricate", program: ["build-local"] };
      builder.scriptCursor = 0;

      advanceWorld(world, 1);
      return world.artifacts.find((artifact) => artifact.creatorId === builder.id)!;
    };

    const inherited = constructNearParent("no-communication");
    expect(inherited.parentId).toBe("parent");
    expect(inherited.generation).toBe(2);
    expect(inherited.specification?.name).toBe("Inherited Veil");

    const physicalOnly = constructNearParent("no-explicit-culture");
    expect(physicalOnly.parentId).toBeUndefined();
    expect(physicalOnly.generation).toBe(1);
    expect(physicalOnly.authors).toEqual(["A002"]);
    expect(physicalOnly.specification).toBeUndefined();
  });

  it("replays the same seed exactly", () => {
    expect(signature(1_200)).toEqual(signature(1_200));
  });

  it("creates persistent artifacts and executable lineages without assigned roles", () => {
    const world = createInitialWorld(260826081, 0);
    engageAllAgentsInPersistentActivities(world);
    advanceWorld(world, 800);
    expect(world.artifacts.length).toBeGreaterThan(4);
    expect(world.artifacts.some((artifact) => artifact.parentId && artifact.generation > 1)).toBe(
      true,
    );
    expect(new Set(world.agents.map((agent) => agent.script.actionId)).size).toBeGreaterThan(1);
    expect(world.artifacts.some((artifact) => artifact.uses > 0)).toBe(true);
    expect(world.artifacts.some((artifact) => artifact.adopters.length > 0)).toBe(true);
    for (const artifact of world.artifacts) {
      expect(artifact.contributors).toContain(artifact.creatorId);
      if (!artifact.parentId) continue;
      const parent = world.artifacts.find((candidate) => candidate.id === artifact.parentId);
      if (parent)
        expect(controllerBehaviorDiffers(parent.controller, artifact.controller)).toBe(true);
    }
  }, 15_000);

  it("does not treat revision metadata alone as an executable fork", () => {
    const parent = { sensor: "moisture", threshold: 0.5, action: "grow", revision: 1 } as const;
    expect(controllerBehaviorDiffers(parent, { ...parent, revision: 2 })).toBe(false);
    expect(controllerBehaviorDiffers(parent, { ...parent, threshold: 0.51, revision: 2 })).toBe(
      true,
    );
  });

  it("requires complete evidence and genuinely new controller behavior for validation", () => {
    const prior = fluxArtifact("remediate");
    prior.controller.threshold = 0.43;
    const candidate = fluxArtifact("remediate");
    candidate.id = "candidate";
    candidate.controller.threshold = 0.44;
    candidate.stationId = "S4";
    candidate.process = "foundry";
    candidate.performance = 0.7;
    candidate.specification = {
      name: "Basalt Remediation Veil",
      claimedFunction: "Reduce contamination around the installed material.",
      architecture: "Layered mineral lattice with bounded exchange channels.",
      bioInspiration: "porous volcanic microbial mats",
      predictedEffects: "Lower local contamination while retaining structural service.",
    };

    expect(controllerBehaviorSignature(candidate.controller)).toBe(
      controllerBehaviorSignature(prior.controller),
    );
    expect(artifactValidationEvidence(candidate, [prior])).toMatchObject({
      testedMaterial: true,
      completeSpecification: true,
      installedAgentController: true,
      performanceThreshold: true,
      processProvenance: true,
      behaviorallyNovel: false,
      serviceObserved: false,
    });

    candidate.controller.threshold = 0.61;
    candidate.serviceInspectedBy = ["A002"];
    expect(controllerBehaviorSignature(candidate.controller)).not.toBe(
      controllerBehaviorSignature(prior.controller),
    );
    expect(Object.values(artifactValidationEvidence(candidate, [prior])).every(Boolean)).toBe(true);
  });

  it("balances portfolio magnitude against its weakest service", () => {
    expect(balancedPortfolioScore([1, 1, 1])).toBe(1);
    expect(balancedPortfolioScore([1, 0])).toBe(0.25);
    expect(balancedPortfolioScore([0, 0])).toBe(0);
  });

  it("keeps resources and health inside the physical schema", () => {
    const world = createInitialWorld(17, 0);
    engageAllAgentsInPersistentActivities(world);
    advanceWorld(world, 800);
    for (const agent of world.agents) {
      for (const amount of Object.values(agent.inventory)) expect(amount).toBeGreaterThanOrEqual(0);
    }
    for (const artifact of world.artifacts) {
      expect(artifact.health).toBeGreaterThanOrEqual(0);
      expect(artifact.health).toBeLessThanOrEqual(1);
      expect(artifact.performance).toBeGreaterThanOrEqual(0);
      expect(artifact.performance).toBeLessThanOrEqual(1);
    }
    const bestActivePerformance = world.artifacts
      .filter((artifact) => artifact.health > 0.1)
      .reduce((best, artifact) => Math.max(best, artifact.performance), 0);
    const metrics = calculateMetrics(world);
    expect(metrics.bestArtifactPerformance).toBe(bestActivePerformance);
    expect(metrics.discoveryFrontierPerformance).toBeGreaterThanOrEqual(bestActivePerformance);
    expect(metrics.discoveryFrontierAuc).toBeGreaterThan(0);
    expect(metrics.discoveryFrontierAuc).toBeLessThanOrEqual(metrics.discoveryFrontierPerformance);
    const frontier = metrics.discoveryFrontierPerformance;
    for (const artifact of world.artifacts) artifact.performance = 0;
    expect(calculateMetrics(world).discoveryFrontierPerformance).toBe(frontier);
  }, 15_000);

  it("rejects model output outside the narrow action schema", () => {
    const world = createInitialWorld(9, 0);
    const invalid = {
      goal: "declare-victory",
      targetMaterial: "infinite-gold",
      controllerAction: "execute-javascript",
      note: "trust me",
      source: "openrouter",
    } as unknown as AgentDirective;
    expect(applyDirective(world, "A001", invalid)).toBe(false);
    expect(world.agents[0]?.directive.source).toBe("instinct");
  });

  it("gives every agent one fixed staggered decision opportunity per macroturn", () => {
    const world = createInitialWorld(12, 0);
    const scheduled = Array.from({ length: MODEL_MACROTURN_INTERVAL_TICKS }, (_, index) =>
      decisionAgentsDue(world, index + 1),
    );
    const ids = scheduled.flatMap((agents) => agents.map((agent) => agent.id));

    expect(ids).toHaveLength(100);
    expect(new Set(ids).size).toBe(100);
    expect(Math.max(...scheduled.map((agents) => agents.length))).toBe(
      Math.ceil(100 / MODEL_MACROTURN_INTERVAL_TICKS),
    );
    for (const agent of world.agents) {
      expect(agent.decisionPhase).toBe(decisionPhaseForAgent(agent.id));
      expect(agent.nextDecisionTick).toBe(nextScheduledDecisionTick(0, agent.decisionPhase));
    }
  });

  it("creates matched 50, 100, and 200-agent population-scaling worlds", () => {
    const populations = [50, 100, 200] as const;
    const worlds = populations.map((population) =>
      createInitialWorld(3202, 0, "full-culture", population),
    );

    for (const [index, world] of worlds.entries()) {
      const population = populations[index]!;
      expect(world.targetAgentCount).toBe(population);
      expect(world.agents).toHaveLength(population);
      expect(world.agents[0]?.id).toBe("A001");
      expect(world.agents.at(-1)?.id).toBe(`A${String(population).padStart(3, "0")}`);
      const scheduled = Array.from({ length: MODEL_MACROTURN_INTERVAL_TICKS }, (_, tick) =>
        decisionAgentsDue(world, tick + 1),
      );
      const ids = scheduled.flatMap((agents) => agents.map((agent) => agent.id));
      expect(ids).toHaveLength(population);
      expect(new Set(ids).size).toBe(population);
      expect(Math.max(...scheduled.map((agents) => agents.length))).toBe(
        Math.ceil(population / MODEL_MACROTURN_INTERVAL_TICKS),
      );
      for (const agent of world.agents) {
        expect(agent.decisionPhase).toBe(
          decisionPhaseForAgent(agent.id, MODEL_MACROTURN_INTERVAL_TICKS, population),
        );
      }
    }

    expect(worlds[0]!.terrain).toEqual(worlds[1]!.terrain);
    expect(worlds[1]!.terrain).toEqual(worlds[2]!.terrain);
    expect(worlds[0]!.stations).toEqual(worlds[1]!.stations);
    expect(worlds[1]!.stations).toEqual(worlds[2]!.stations);
    expect(worlds[0]!.agents.map(({ id, x, y }) => ({ id, x, y }))).toEqual(
      worlds[1]!.agents.slice(0, 50).map(({ id, x, y }) => ({ id, x, y })),
    );

    const matchedAblation = createInitialWorld(3202, 0, "no-communication", 100);
    expect(matchedAblation.terrain).toEqual(worlds[1]!.terrain);
    expect(matchedAblation.stations).toEqual(worlds[1]!.stations);
    expect(
      matchedAblation.agents.map(({ id, x, y, decisionPhase }) => ({
        id,
        x,
        y,
        decisionPhase,
      })),
    ).toEqual(
      worlds[1]!.agents.map(({ id, x, y, decisionPhase }) => ({ id, x, y, decisionPhase })),
    );

    ensureAgentOperatingSystem(worlds[0]!);
    expect(worlds[0]!.agents).toHaveLength(50);
  });

  it("preserves an activity between scheduled successful AI decisions", () => {
    const world = createInitialWorld(13, 0);
    const agent = world.agents[0]!;
    const directive = structuredClone(agent.directive);
    const revision = agent.script.revision;
    const updatedTick = agent.script.updatedTick;

    expect(
      applyDirective(
        world,
        agent.id,
        { ...agent.directive, goal: "gather", note: "unscheduled change", source: "openrouter" },
        false,
        agent.nextDecisionTick - 1,
      ),
    ).toBe(false);
    advanceWorld(world, MODEL_MACROTURN_INTERVAL_TICKS - 1);
    expect(agent.directive).toEqual(directive);
    expect(agent.script.revision).toBe(revision);
    expect(agent.script.updatedTick).toBe(updatedTick);
  });

  const heldDirective: AgentDirective = {
    goal: "explore",
    targetMaterial: "mineral",
    controllerAction: "grow",
    note: "hold a stable activity",
    source: "openrouter",
    holdMacroturns: 8,
  };

  function holdFirstAgent(world: WorldState, directive = heldDirective) {
    const agent = world.agents[0]!;
    // A wake-up during the lead-in can move the agent's decision earlier.
    while (world.tick < agent.nextDecisionTick - 1) advanceWorld(world, 1);
    agent.energy = 0.9;
    agent.inventory.water = 3;
    const decisionTick = agent.nextDecisionTick;
    expect(applyDirective(world, agent.id, directive, false, decisionTick)).toBe(true);
    expect(agent.nextDecisionTick).toBe(decisionTick + 8 * MODEL_MACROTURN_INTERVAL_TICKS);
    // Count only wake-ups after this hold starts, and forget any wake during the lead-in.
    world.llm.holdWakeUps = 0;
    delete agent.lastWakeTick;
    return { agent, decisionTick };
  }

  it("schedules Clef holds as whole macroturns on the agent's fixed phase", () => {
    const world = createInitialWorld(15, 0);
    const agent = world.agents[0]!;
    const decisionTick = agent.nextDecisionTick;
    const held = { ...heldDirective, holdMacroturns: 4 as const };
    expect(
      applyDirective(world, agent.id, { ...held, holdMacroturns: 3 as 4 }, false, decisionTick),
    ).toBe(false);
    expect(agent.nextDecisionTick).toBe(decisionTick);
    expect(applyDirective(world, agent.id, held, false, decisionTick)).toBe(true);
    expect(agent.directive.holdMacroturns).toBe(4);
    expect(agent.nextDecisionTick).toBe(decisionTick + 4 * MODEL_MACROTURN_INTERVAL_TICKS);
    for (const skipped of [1, 2, 3])
      expect(
        decisionAgentsDue(world, decisionTick + skipped * MODEL_MACROTURN_INTERVAL_TICKS),
      ).not.toContain(agent);
    expect(decisionAgentsDue(world, agent.nextDecisionTick)).toContain(agent);
    expect(world.llm.holdSkipsScheduled).toBe(3);
    expect(decisionHoldStats(world).meanScheduledHoldMacroturns).toBeCloseTo(1.03);

    for (const directive of [
      { ...heldDirective, source: "instinct" as const },
      { ...heldDirective, holdMacroturns: undefined },
    ]) {
      const tick = agent.nextDecisionTick;
      expect(applyDirective(world, agent.id, directive, false, tick)).toBe(true);
      expect(agent.directive.holdMacroturns).toBe(1);
      expect(agent.nextDecisionTick).toBe(tick + MODEL_MACROTURN_INTERVAL_TICKS);
    }
    const failedTick = agent.nextDecisionTick;
    expect(recordFailedDecision(world, agent.id, failedTick, "invalid model decision")).toBe(true);
    expect(agent.nextDecisionTick).toBe(failedTick + MODEL_MACROTURN_INTERVAL_TICKS);
    expect(world.llm.holdSkipsScheduled).toBe(3);

    const legacy = world.llm as Partial<WorldState["llm"]>;
    delete legacy.holdWakeUps;
    delete legacy.holdSkipsScheduled;
    ensureAgentOperatingSystem(world);
    expect(world.llm).toMatchObject({ holdWakeUps: 0, holdSkipsScheduled: 0 });
  });

  it("keeps a hold while carried water still covers low energy", () => {
    const world = createInitialWorld(16, 0, "full-culture", 1);
    const { agent, decisionTick } = holdFirstAgent(world);
    agent.energy = 0.3;
    advanceWorld(world, 2);
    expect(agent.nextDecisionTick).toBe(decisionTick + 8 * MODEL_MACROTURN_INTERVAL_TICKS);
    expect(world.llm.holdWakeUps).toBe(0);
  });

  it.each(["low reserve", "reboot"] as const)(
    "wakes a holding agent at its next check after a %s",
    (trigger) => {
      const world = createInitialWorld(16, 0, "full-culture", 1);
      const { agent, decisionTick } = holdFirstAgent(world);
      advanceWorld(world, 1);
      expect(agent.nextDecisionTick).toBe(decisionTick + 8 * MODEL_MACROTURN_INTERVAL_TICKS);
      agent.energy = trigger === "reboot" ? 0.001 : 0.3;
      agent.inventory.water = trigger === "reboot" ? 0 : 1;
      advanceWorld(world, 1);
      if (trigger === "reboot") expect(world.events[0]?.text).toContain("rebooted");
      expect(agent.nextDecisionTick).toBe(decisionTick + DECISION_CHECK_INTERVAL_TICKS);
      expect(agent.nextDecisionTick).toBe(
        nextScheduledDecisionTick(world.tick, agent.decisionPhase, DECISION_CHECK_INTERVAL_TICKS),
      );
      expect(world.llm).toMatchObject({ holdWakeUps: 1, holdSkipsScheduled: 0 });
      advanceWorld(world, 3);
      expect(world.llm.holdWakeUps).toBe(1);
      expect(decisionAgentsDue(world, decisionTick + DECISION_CHECK_INTERVAL_TICKS)).toContain(
        agent,
      );
    },
  );

  it("defers a lasting condition's next wake to a full macroturn after the last one", () => {
    const world = createInitialWorld(16, 0, "full-culture", 1);
    const { agent, decisionTick } = holdFirstAgent(world);
    agent.energy = 0.3;
    agent.inventory.water = 0;
    advanceWorld(world, 1);
    const wakeTick = decisionTick + DECISION_CHECK_INTERVAL_TICKS;
    expect(agent.nextDecisionTick).toBe(wakeTick);
    while (world.tick < wakeTick - 1) advanceWorld(world, 1);
    expect(agent.nextDecisionTick).toBe(wakeTick);
    expect(applyDirective(world, agent.id, heldDirective, false, wakeTick)).toBe(true);
    agent.energy = 0.3;
    agent.inventory.water = 0;
    advanceWorld(world, 30);
    expect(agent.nextDecisionTick).toBe(wakeTick + MODEL_MACROTURN_INTERVAL_TICKS);
    expect(decisionAgentsDue(world, wakeTick + DECISION_CHECK_INTERVAL_TICKS)).not.toContain(agent);
    expect(world.llm.holdWakeUps).toBe(2);
  });

  it("wakes a holding agent after its program fails for a full cycle", () => {
    const world = createInitialWorld(17, 0, "full-culture", 1);
    world.artifacts = [];
    const { agent, decisionTick } = holdFirstAgent(world);
    agent.script.program = ["inspect-local", "repair-local"];
    advanceWorld(world, 1);
    expect(agent.failedPrimitiveStreak).toBe(1);
    expect(agent.nextDecisionTick).toBe(decisionTick + 8 * MODEL_MACROTURN_INTERVAL_TICKS);
    advanceWorld(world, 1);
    expect(agent.nextDecisionTick).toBe(decisionTick + DECISION_CHECK_INTERVAL_TICKS);
    expect(world.llm.holdWakeUps).toBe(1);
  });

  it.each(["completes", "fails"] as const)(
    "wakes a holding agent when its crafting commitment %s",
    (outcome) => {
      const world = createInitialWorld(18, 0, "full-culture", 1);
      world.actionLibrary.push({
        id: "woven-filter",
        name: "Woven filter",
        icon: "◇",
        algorithm: "Combine fungus and cellulose.",
        program: ["craft-local"],
        recipe: ["fungus", "cellulose"],
        authorId: "A002",
        createdTick: 0,
        uses: 0,
      });
      const agent = world.agents[0]!;
      agent.craftingTarget = {
        mode: "craft",
        actionId: outcome === "completes" ? "woven-filter" : "lost-recipe",
        actionName: "Woven filter",
        ingredients: ["fungus", "cellulose"],
        purpose: "learn and preserve Woven filter",
        startedTick: 0,
      };
      agent.inventory.fungus = 2;
      agent.inventory.cellulose = 2;
      const { decisionTick } = holdFirstAgent(world, { ...heldDirective, goal: "craft" });
      expect(agent.script.program[0]).toBe("craft-local");
      advanceWorld(world, 1);
      expect(agent.craftingTarget).toBeUndefined();
      expect(agent.crafts).toBe(outcome === "completes" ? 1 : 0);
      expect(agent.nextDecisionTick).toBe(decisionTick + DECISION_CHECK_INTERVAL_TICKS);
      expect(world.llm.holdWakeUps).toBe(1);
    },
  );

  it("delivers queued speech at a woken recipient's early decision", () => {
    const world = createInitialWorld(19, 0);
    const { agent: recipient, decisionTick } = holdFirstAgent(world);
    advanceWorld(world, 1);
    const sender = world.agents[1]!;
    sender.x = recipient.x + 1;
    sender.y = recipient.y;
    expect(deliverSpeech(world, sender.id, "Mineral east here.")).toBe(true);
    recipient.energy = 0.3;
    recipient.inventory.water = 0;
    advanceWorld(world, 1);
    expect(recipient.nextDecisionTick).toBe(decisionTick + DECISION_CHECK_INTERVAL_TICKS);
    // Ambient speech from the lead-in may arrive too; the sender's sentence must be among it.
    expect(deliverMessagesDue(world, recipient.id, recipient.nextDecisionTick)).toBeGreaterThan(0);
    expect(recipient.heardMessages).toContainEqual(
      expect.objectContaining({ fromId: sender.id, text: "Mineral east here." }),
    );
  });

  it("keeps held and woken decisions on each agent's check grid and counts avoided decisions", () => {
    const world = createInitialWorld(20, 0);
    const holds = [1, 2, 4, 8] as const;
    const activities = ["gather", "explore", "build", "inspect", "maintain"] as const;
    const decisions = new Map<string, number[]>();
    const offPhase: string[] = [];
    for (let candidate = 1; candidate <= 1_200; candidate += 1) {
      const due = decisionAgentsDue(world, candidate);
      expect(new Set(due.map((agent) => agent.id)).size).toBe(due.length);
      for (const agent of due) {
        const ticks = decisions.get(agent.id) ?? [];
        ticks.push(candidate);
        decisions.set(agent.id, ticks);
        const holdMacroturns = holds[(Number(agent.id.slice(1)) + ticks.length) % holds.length];
        const goal = activities[ticks.length % activities.length]!;
        expect(
          applyDirective(
            world,
            agent.id,
            { ...heldDirective, goal, holdMacroturns },
            false,
            candidate,
          ),
        ).toBe(true);
      }
      // Even agents keep their reserves, so their holds skip slots; odd agents drain and wake.
      for (const agent of world.agents)
        if (Number(agent.id.slice(1)) % 2 === 0) agent.inventory.water = 3;
      advanceWorld(world, 1);
      for (const agent of world.agents)
        if (
          agent.nextDecisionTick <= world.tick ||
          (agent.nextDecisionTick - agent.decisionPhase) % DECISION_CHECK_INTERVAL_TICKS !== 0
        )
          offPhase.push(`${agent.id}@T${world.tick}`);
    }
    expect(offPhase).toEqual([]);
    // Each hold avoids the macroturn slots that passed before the agent's next actual decision.
    let avoided = 0;
    for (const ticks of decisions.values()) {
      for (const [index, tick] of ticks.entries()) {
        if (!index) continue;
        const gap = tick - ticks[index - 1]!;
        expect(gap % DECISION_CHECK_INTERVAL_TICKS).toBe(0);
        avoided += Math.floor((gap - 1) / MODEL_MACROTURN_INTERVAL_TICKS);
      }
      avoided += Math.floor((world.tick - ticks.at(-1)!) / MODEL_MACROTURN_INTERVAL_TICKS);
    }
    expect(decisions.size).toBe(world.agents.length);
    expect(world.llm.holdWakeUps).toBeGreaterThan(0);
    expect(avoided).toBeGreaterThan(0);
    expect(decisionHoldStats(world).decisionsAvoided).toBe(avoided);
  }, 15_000);

  it("migrates existing worlds to persistent per-agent schedules without resetting activity", () => {
    const world = createInitialWorld(14, 0);
    const agent = world.agents[37]!;
    const directive = structuredClone(agent.directive);
    const script = structuredClone(agent.script);
    world.tick = 137;
    world.messages = [
      { id: "legacy-message", tick: 120, fromId: "A001", toId: "A002", text: "Water east." },
    ];
    const legacy = world as unknown as {
      version: number;
      agents: Array<{
        decisionPhase?: number;
        nextDecisionTick?: number;
        scriptCursor?: number;
        crafts?: number;
        curiosity?: number;
        lastCreativeTick?: number;
        materialPurposes?: Record<string, string>;
      }>;
    };
    legacy.version = 2;
    delete legacy.agents[37]!.decisionPhase;
    delete legacy.agents[37]!.nextDecisionTick;
    delete legacy.agents[37]!.scriptCursor;
    delete legacy.agents[37]!.crafts;
    delete legacy.agents[37]!.curiosity;
    delete legacy.agents[37]!.lastCreativeTick;
    delete legacy.agents[37]!.materialPurposes;

    ensureAgentOperatingSystem(world);
    expect(world.version).toBe(11);
    expect(world.interactionCondition).toBe("full-culture");
    expect(agent.directive).toEqual(directive);
    expect(agent.script).toEqual(script);
    expect(agent.decisionPhase).toBe(decisionPhaseForAgent(agent.id));
    expect(agent.nextDecisionTick).toBe(nextScheduledDecisionTick(world.tick, agent.decisionPhase));
    expect(agent.scriptCursor).toBe(0);
    expect(agent.crafts).toBe(0);
    expect(agent.curiosity).toBeGreaterThanOrEqual(0);
    expect(agent.lastCreativeTick).toBe(world.tick - 600);
    expect(agent.materialPurposes).toEqual({});
    expect(world.actionLibrary.map((action) => action.id)).toEqual(
      expect.arrayContaining(["craft", "creative-session"]),
    );
    expect(world.messages[0]).toMatchObject({ deliverAtTick: 120, deliveredTick: 120 });
  });

  it("starts artifact flux and strict validation evidence without inventing history", () => {
    const world = createInitialWorld(14, 0);
    world.tick = 137;
    world.artifacts.push({
      id: "T000012-A001",
      name: "Legacy Veil",
      x: 4,
      y: 5,
      material: "fungus",
      health: 0.8,
      performance: 0.64,
      generation: 1,
      creatorId: "A001",
      authors: ["A001"],
      contributors: ["A001"],
      adopters: [],
      controller: { sensor: "contamination", threshold: 0.4, action: "remediate", revision: 1 },
      builtAt: 12,
      uses: 3,
      validated: true,
    });

    ensureAgentOperatingSystem(world);
    const artifact = world.artifacts[0]!;

    expect(world.version).toBe(11);
    expect(artifact.storedWater).toBe(0);
    expect(artifact.reserve).toBe(1.5);
    expect(artifact.flux).toEqual({
      waterCollected: 0,
      contaminationRemoved: 0,
      reserveConsumed: 0,
      maintenanceInput: 0,
    });
    expect(artifact.fluxTrackingStartedTick).toBe(137);
    expect(artifact.lastService).toBe(0);
    expect(artifact.serviceEma).toBe(0);
    expect(artifact.serviceIntegral).toBe(0);
    expect(artifact.serviceObservedTicks).toBe(0);
    expect(artifact.serviceTrackingStartedTick).toBe(137);
    expect(artifact.validation).toEqual({
      testedMaterial: true,
      completeSpecification: false,
      installedAgentController: true,
      performanceThreshold: true,
      processProvenance: false,
      behaviorallyNovel: true,
      serviceObserved: false,
    });
    expect(artifact.validated).toBe(false);
    expect(artifact.serviceInspectedBy).toEqual([]);
  });

  it("canonicalizes and caps a full legacy action library without evicting base actions", () => {
    const world = createInitialWorld(260826081, 0);
    const legacyBase = world.actionLibrary.slice(0, 5);
    const dynamicActions: AgentActionDefinition[] = Array.from({ length: 59 }, (_, index) => ({
      id: `legacy-${index}`,
      name: `Legacy ${index}`,
      icon: "✧",
      algorithm: `Legacy bounded behavior number ${index} retained through migration.`,
      program: [
        modelActionPrimitives[index % modelActionPrimitives.length]!,
        modelActionPrimitives[Math.floor(index / modelActionPrimitives.length)]!,
        "scan-local",
      ],
      authorId: "A001",
      createdTick: index + 1,
      uses: index,
    }));
    world.actionLibrary = [...legacyBase, ...dynamicActions];

    ensureAgentOperatingSystem(world);
    const baseIds = [
      "survey",
      "forage",
      "fabricate",
      "study",
      "steward",
      "craft",
      "creative-session",
    ];
    expect(world.actionLibrary).toHaveLength(64);
    expect(world.actionLibrary.slice(0, baseIds.length).map((action) => action.id)).toEqual(
      baseIds,
    );

    expect(
      registerAction(
        world.actionLibrary,
        {
          name: "Newest Safe Action",
          icon: "⟡",
          algorithm: "Execute a distinct bounded four-step roaming behavior after migration.",
          program: ["roam", "roam", "roam", "roam"],
        },
        "A002",
        world.tick,
      ),
    ).toBeDefined();
    expect(world.actionLibrary).toHaveLength(64);
    expect(baseIds.every((id) => world.actionLibrary.some((action) => action.id === id))).toBe(
      true,
    );
  });

  it("compacts durable episodic memory under a hard token budget", () => {
    const entries = Array.from({ length: 12 }, (_, index) => {
      const content = `Agent observed water and artifact evidence at tick ${index}.`;
      return {
        seq: index + 1,
        tick: index,
        kind: index % 2 === 0 ? "discovery" : "decision",
        content,
        tokens: estimateMemoryTokens(content),
      };
    });
    const compacted = compactMemoryLog(entries, "", 40, 24)!;

    expect(compacted.removed).toBeGreaterThan(0);
    expect(compacted.throughSeq).toBeGreaterThan(0);
    expect(compacted.totalTokens).toBeLessThanOrEqual(40);
    expect(compacted.summary).toContain("COMPACTED LONG-TERM MEMORY");
    expect(compacted.kept.at(-1)?.seq).toBe(12);
  });

  it("collapses only consecutive identical memories into tick-ranged runs", () => {
    const content = "A001 chose explore: continue local survey";
    const tokens = estimateMemoryTokens(content);
    const collapsed = collapseRepeatedMemory([
      { seq: 1, tick: 60, kind: "decision", content, tokens },
      { seq: 2, tick: 120, kind: "decision", content: ` ${content} `, tokens },
      { seq: 3, tick: 130, kind: "heard", content: "Heard A002: Water north.", tokens: 8 },
      { seq: 4, tick: 180, kind: "decision", content, tokens },
    ]);

    expect(memoryRunKey("Decision", ` ${content} `)).toBe(memoryRunKey("decision", content));
    expect(collapsed).toHaveLength(3);
    expect(collapsed[0]).toMatchObject({
      seq: 2,
      tick: 120,
      firstTick: 60,
      lastTick: 120,
      repeatCount: 2,
      content,
    });
    expect(collapsed[2]).toMatchObject({ firstTick: 180, lastTick: 180, repeatCount: 1 });
  });

  it("excludes repetitive speech chatter from compacted summaries and tight model memory context", () => {
    const entries = [
      {
        seq: 1,
        tick: 10,
        kind: "heard",
        content: "Heard A029: “Ground plain here keep searching.”",
        tokens: 18,
      },
      {
        seq: 2,
        tick: 20,
        kind: "said",
        content: "Said to A015: “Ground plain here keep searching.”",
        tokens: 18,
      },
      {
        seq: 3,
        tick: 30,
        kind: "craft",
        content: "A001 crafted Tidal Dew Wick from water + fungus",
        tokens: 18,
      },
      {
        seq: 4,
        tick: 40,
        kind: "decision",
        content: "A001 chose explore: survey ridge",
        tokens: 14,
      },
    ];
    const compacted = compactMemoryLog(entries, "", 50, 20)!;
    expect(compacted.summary).not.toContain("Ground plain here keep searching");
    expect(compacted.summary).toContain("crafted Tidal Dew Wick");

    const legacySummary = [
      "# COMPACTED LONG-TERM MEMORY",
      ...Array.from(
        { length: 120 },
        (_, index) => `- T${100 + index} Heard A029: “Ground plain here keep searching.”`,
      ),
      "- T900 A001 built Basalt Veil at foundry",
    ].join("\n");
    const formatted = formatMemoryContext(legacySummary, entries, 400);
    expect(formatted.recent).toHaveLength(4);
    expect(formatted.summary).toContain("built Basalt Veil");
    expect(formatted.summary).not.toContain("Ground plain here");
    expect(JSON.stringify(formatted).length).toBeLessThan(650);

    const dirtyWithEmptySection = [
      "# COMPACTED LONG-TERM MEMORY",
      "T100–T200: 50 memories compressed into 10 runs (heard 40, said 10).",
      "Durable signals:",
      "- T120 Heard A029: “Ground plain here keep searching.”",
      "- T140 Said to A015: “Ground plain here keep searching.”",
      "T201–T300: 20 memories compressed into 5 runs (build 1, heard 19).",
      "Durable signals:",
      "- T250 A001 built Basalt Veil at foundry",
      "- T260 Heard A003: “Ground plain here keep searching.”",
    ].join("\n");
    const scrubbed = scrubMemorySummary(dirtyWithEmptySection);
    expect(scrubbed).toBe(
      [
        "# COMPACTED LONG-TERM MEMORY",
        "T100–T200: 50 memories compressed into 10 runs (heard 40, said 10).",
        "T201–T300: 20 memories compressed into 5 runs (build 1, heard 19).",
        "Durable signals:",
        "- T250 A001 built Basalt Veil at foundry",
      ].join("\n"),
    );
    expect(scrubMemorySummary(scrubbed)).toBe(scrubbed);
    expect(
      scrubMemorySummary("# COMPACTED LONG-TERM MEMORY\nDurable signals:\n- T1 Heard A1: hi"),
    ).toBe("");
  });

  it("stops gathering a reserved crafting ingredient once the craft requirement and stock target are met", () => {
    const world = createInitialWorld(260826081, 0);
    const agent = world.agents[0]!;
    const chitinIndex = world.terrain.findIndex(
      (tile) => tile.terrain === "chitin" && tile.richness >= 0.3,
    );
    expect(chitinIndex).toBeGreaterThanOrEqual(0);
    agent.x = chitinIndex % 96;
    agent.y = Math.floor(chitinIndex / 96);
    agent.inventory.chitin = 10;
    agent.inventory.fungus = 0.5;
    agent.craftingTarget = {
      mode: "craft",
      actionId: "test-craft",
      actionName: "Test Craft",
      ingredients: ["fungus", "chitin"],
      purpose: "test hoarding guard",
      startedTick: 0,
    };
    agent.materialPurposes = { fungus: "test hoarding guard", chitin: "test hoarding guard" };
    agent.script = {
      ...agent.script,
      actionId: "craft",
      program: ["gather-local"],
    };
    agent.scriptCursor = 0;

    advanceWorld(world, 1);
    expect(agent.inventory.chitin).toBe(10);
    expect(agent.script.lastResult).toBe("gather-local precondition failed");

    // A double-water craft requires 4 water (> normal stockTarget 3), so gathering water at 3.5 stays allowed.
    const tidalIndex = world.terrain.findIndex(
      (tile) => tile.terrain === "tidal" && tile.richness >= 0.5,
    );
    agent.x = tidalIndex % 96;
    agent.y = Math.floor(tidalIndex / 96);
    agent.energy = 0.9;
    agent.inventory.water = 3.5;
    agent.craftingTarget.ingredients = ["water", "water"];
    agent.scriptCursor = 0;
    advanceWorld(world, 1);
    expect(agent.inventory.water).toBeGreaterThan(3.5);
  });

  it("switches off a target-less crafting program locally when early wake is capped after craft completion", () => {
    const world = createInitialWorld(260826081, 0);
    const agent = world.agents[0]!;
    const decisionTick = agent.nextDecisionTick;
    agent.curiosity = 1;
    agent.energy = 0.5;
    agent.inventory.water = 1.0;
    agent.inventory.fungus = 2;
    agent.inventory.mineral = 2;
    // Simulate having already used the one early wake allowed this macroturn.
    agent.lastWakeTick = decisionTick;
    expect(
      applyDirective(
        world,
        agent.id,
        {
          goal: "create",
          targetMaterial: "fungus",
          controllerAction: "grow",
          note: "test wake-capped completion fallback",
          source: "openrouter",
          actionId: "creative-session",
          holdMacroturns: 4,
          creativeSession: {
            name: "Mineral Ridge Scan",
            icon: "✦",
            algorithm: "Scan terrain then seek stations and roam across nearby ridges.",
            program: ["scan-local", "seek-station", "roam"],
            ingredients: ["fungus", "mineral"],
            purpose: "map stations without stalling",
          },
        },
        true,
        decisionTick,
      ),
    ).toBe(true);

    advanceWorld(world, 1);
    expect(agent.craftingTarget).toBeUndefined();
    expect(agent.script.actionId).toBe("forage");
    expect(agent.directive.goal).toBe("gather");
    expect(agent.directive.targetMaterial).toBe("water");
    expect(agent.script.lastResult).toBe("built a novel action");

    // Subsequent ticks must execute forage instead of stalling on mix-local and rebooting.
    advanceWorld(world, 20);
    expect(agent.script.lastResult).not.toContain("mix-local");
    expect(agent.script.lastResult).not.toContain("seek-crafting-material");
  });
});
