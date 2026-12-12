import { describe, expect, it } from "vite-plus/test";
import {
  buildArtifactSpecRequestBody,
  buildCreativeSessionRequestBody,
  compactWorldDiaryEvidence,
  creativeDuplicateStats,
  overusedFirstSteps,
  parseBuildSpecReply,
  parseCreativeSessionReply,
  planDirectiveTextGeneration,
  takenProgramSignatures,
  underrepresentedMaterialPairs,
} from "./generation-prompts";
import { createInitialWorld, nearestProcessingStation } from "./engine";
import type { AgentDirective, ArtifactSpecification } from "./types";

const sampleSpec: ArtifactSpecification = {
  name: "Basalt Dew Lattice",
  claimedFunction: "Condenses humid air over porous mineral ribs into local storage.",
  architecture: "Stepped basalt channels bound by fine mineral struts.",
  bioInspiration: "desert beetle elytra",
  predictedEffects: "Captures moisture locally when humidity rises.",
};

function directive(overrides: Partial<AgentDirective> = {}): AgentDirective {
  return {
    goal: "build",
    targetMaterial: "mineral",
    controllerAction: "collect-water",
    actionId: "fabricate",
    note: "build: mineral",
    source: "openrouter",
    ...overrides,
  };
}

describe("planDirectiveTextGeneration", () => {
  it("skips non-build and non-create goals, active creative commitments, and disabled mechanisms", () => {
    const world = createInitialWorld(42, 0);
    const agent = world.agents[0]!;
    expect(
      planDirectiveTextGeneration({
        agent,
        world,
        directive: directive({ goal: "gather" }),
        artifactSpecificationsEnabled: true,
        skillLibraryEnabled: true,
      }),
    ).toEqual({ kind: "skip" });

    expect(
      planDirectiveTextGeneration({
        agent,
        world,
        directive: directive({ goal: "create" }),
        artifactSpecificationsEnabled: true,
        skillLibraryEnabled: false,
      }),
    ).toEqual({ kind: "skip" });

    agent.craftingTarget = {
      mode: "creative",
      actionName: "In progress",
      ingredients: ["fungus", "mineral"],
      purpose: "already committed",
      startedTick: 0,
    };
    expect(
      planDirectiveTextGeneration({
        agent,
        world,
        directive: directive({ goal: "create" }),
        artifactSpecificationsEnabled: true,
        skillLibraryEnabled: true,
      }),
    ).toEqual({ kind: "skip" });
  });

  it("skips build generation when the agent lacks materials and its program cannot gather", () => {
    const world = createInitialWorld(42, 0);
    const agent = world.agents[0]!;
    expect(
      planDirectiveTextGeneration({
        agent,
        world,
        directive: directive({ goal: "build", actionId: "fabricate" }),
        artifactSpecificationsEnabled: true,
        skillLibraryEnabled: true,
      }),
    ).toEqual({ kind: "skip", reason: "insufficient build material" });

    // A learned skill that both gathers and builds can still construct during the macroturn.
    world.actionLibrary.push({
      id: "gather-and-build",
      name: "Gather Build",
      icon: "⚒",
      algorithm: "Gather local matter then move to a station and build.",
      program: ["gather-local", "seek-station", "build-local"],
      authorId: agent.id,
      createdTick: 0,
      uses: 0,
    });
    agent.knownActionIds.push("gather-and-build");
    expect(
      planDirectiveTextGeneration({
        agent,
        world,
        directive: directive({ goal: "build", actionId: "gather-and-build" }),
        artifactSpecificationsEnabled: true,
        skillLibraryEnabled: true,
      }),
    ).toEqual({ kind: "build" });
  });

  it("skips build generation when the agent's own unadopted standing artifact blocks that station", () => {
    const world = createInitialWorld(42, 0);
    const agent = world.agents[0]!;
    agent.inventory.water = 3;
    agent.inventory.mineral = 8;
    const station = nearestProcessingStation(agent, world, "mineral")!;
    world.artifacts.push({
      id: "T000001-A001",
      name: "Prior Lattice",
      x: station.x,
      y: station.y,
      material: "mineral",
      health: 0.9,
      performance: 0.7,
      generation: 1,
      creatorId: agent.id,
      authors: [agent.id],
      contributors: [agent.id],
      adopters: [],
      controller: { sensor: "moisture", threshold: 0.5, action: "collect-water", revision: 1 },
      stationId: station.id,
      process: station.kind,
      builtAt: 1,
      uses: 0,
      validated: false,
    });

    expect(
      planDirectiveTextGeneration({
        agent,
        world,
        directive: directive({ goal: "build", targetMaterial: "mineral" }),
        artifactSpecificationsEnabled: true,
        skillLibraryEnabled: true,
      }),
    ).toEqual({ kind: "skip", reason: "station blocked by unadopted artifact" });

    // Once adopted, building at that station is unblocked again.
    world.artifacts[0]!.adopters.push("A002");
    expect(
      planDirectiveTextGeneration({
        agent,
        world,
        directive: directive({ goal: "build", targetMaterial: "mineral" }),
        artifactSpecificationsEnabled: true,
        skillLibraryEnabled: true,
      }),
    ).toEqual({ kind: "build" });
  });

  it("reuses an unspent build specification across macroturns, then requests a fresh one after building", () => {
    const world = createInitialWorld(42, 0);
    const agent = world.agents[0]!;
    agent.inventory.water = 3;
    agent.inventory.mineral = 8;
    agent.lastDecisionTick = 100;
    agent.directive = directive({
      goal: "build",
      targetMaterial: "mineral",
      controllerAction: "collect-water",
      artifactSpecification: sampleSpec,
    });

    expect(
      planDirectiveTextGeneration({
        agent,
        world,
        directive: directive({
          goal: "build",
          targetMaterial: "mineral",
          controllerAction: "collect-water",
        }),
        artifactSpecificationsEnabled: true,
        skillLibraryEnabled: true,
      }),
    ).toEqual({ kind: "reuse-build", specification: sampleSpec });

    // Once an artifact is actually built at or after lastDecisionTick, a new build gets a fresh spec.
    world.artifacts.push({
      id: "T000120-A001",
      name: sampleSpec.name,
      x: 1,
      y: 1,
      material: "mineral",
      health: 0.9,
      performance: 0.7,
      generation: 1,
      creatorId: agent.id,
      authors: [agent.id],
      contributors: [agent.id],
      adopters: ["A002"],
      controller: { sensor: "moisture", threshold: 0.5, action: "collect-water", revision: 1 },
      stationId: "S99",
      process: "foundry",
      builtAt: 120,
      uses: 1,
      validated: false,
    });
    expect(
      planDirectiveTextGeneration({
        agent,
        world,
        directive: directive({
          goal: "build",
          targetMaterial: "mineral",
          controllerAction: "collect-water",
        }),
        artifactSpecificationsEnabled: true,
        skillLibraryEnabled: true,
      }),
    ).toEqual({ kind: "build" });
  });
});

describe("slim generation request builders and parsers", () => {
  it("builds a cache-friendly slim build specification request", () => {
    const world = createInitialWorld(42, 0);
    const agent = world.agents[0]!;
    const body = buildArtifactSpecRequestBody({
      model: "~deepseek/deepseek-flash-latest",
      agent,
      directive: directive({ targetMaterial: "mineral", controllerAction: "remediate" }),
      localTerrain: "mineral",
      localMoisture: 0.42,
      localContamination: 0.65,
      knownStations: [{ id: "S4", kind: "foundry", x: 10, y: 10 }],
      visibleArtifacts: [],
      recentMemory: ["T100 build: constructed veil"],
      communication: true,
    });
    expect(body.session_id).toBe("stigmergy-build");
    expect(body.reasoning).toEqual({ effort: "none" });
    expect(body.max_tokens).toBe(320);
    expect(JSON.stringify(body).length).toBeLessThan(2_500);
  });

  it("builds a creative session request listing taken programs and underrepresented material pairs", () => {
    const world = createInitialWorld(42, 0);
    world.actionLibrary.push(
      {
        id: "a-1",
        name: "Fungus Gather",
        icon: "✦",
        algorithm: "Gather fungus repeatedly on rich tiles.",
        program: ["gather-local", "gather-local"],
        recipe: ["fungus", "chitin"],
        authorId: "A001",
        createdTick: 10,
        uses: 1,
      },
      {
        id: "a-2",
        name: "Fungus Build",
        icon: "✦",
        algorithm: "Gather fungus then build at station.",
        program: ["gather-local", "build-local"],
        recipe: ["fungus", "mineral"],
        authorId: "A002",
        createdTick: 11,
        uses: 1,
      },
    );
    const taken = takenProgramSignatures(world.actionLibrary);
    expect(taken).toContain("gather-local:gather-local");
    expect(taken).toContain("scan-local:roam");
    expect(taken).not.toContain("mix-local:seek-crafting-material:gather-local");

    expect(overusedFirstSteps(world.actionLibrary, 3)).toEqual(["gather-local (3)"]);

    world.agents[0]!.craftingTarget = {
      mode: "creative",
      actionName: "Dup",
      ingredients: ["fungus", "chitin"],
      purpose: "duplicate test",
      startedTick: 12,
      proposal: {
        name: "Dup",
        icon: "✦",
        algorithm: "Duplicate program.",
        program: ["gather-local", "gather-local"],
      },
    };
    world.agents[1]!.craftingTarget = {
      mode: "creative",
      actionName: "Novel",
      ingredients: ["water", "chitin"],
      purpose: "novel test",
      startedTick: 12,
      proposal: {
        name: "Novel",
        icon: "✦",
        algorithm: "Novel repair roam program.",
        program: ["repair-local", "roam"],
      },
    };
    expect(creativeDuplicateStats(world.agents, world.actionLibrary)).toEqual({
      active: 2,
      duplicatePrograms: 1,
    });

    const pairs = underrepresentedMaterialPairs(world.actionLibrary, 6);
    expect(pairs).toHaveLength(6);
    expect(pairs.some((pair) => pair.startsWith("chitin+fungus"))).toBe(false);

    const body = buildCreativeSessionRequestBody({
      model: "~deepseek/deepseek-flash-latest",
      agent: world.agents[0]!,
      localTerrain: "plain",
      actionLibrary: world.actionLibrary,
      recentMemory: [],
      communication: true,
    });
    expect(body.session_id).toBe("stigmergy-create");
    expect(body.max_tokens).toBe(380);
    const messages = body.messages as Array<{ content: string }>;
    const userPayload = JSON.parse(messages[1]!.content);
    expect(userPayload.takenPrograms).toContain("gather-local:gather-local");
    expect(userPayload.avoidStartingWith).toEqual(["gather-local (3)"]);
    expect(userPayload.underrepresentedPairs).toHaveLength(6);
  });

  it("validates build and creative replies and reports failing field names", () => {
    const goodBuild = parseBuildSpecReply(
      JSON.stringify({
        note: "build basalt filter at foundry",
        speech: "Mineral ready near foundry.",
        artifactSpecification: sampleSpec,
      }),
      true,
    );
    expect(goodBuild).toEqual({
      ok: true,
      value: {
        note: "build basalt filter at foundry",
        speech: "Mineral ready near foundry.",
        artifactSpecification: sampleSpec,
      },
    });
    expect(parseBuildSpecReply("{bad", true)).toEqual({
      ok: false,
      error: "OpenRouter build reply was not valid JSON",
    });
    expect(
      parseBuildSpecReply(
        JSON.stringify({ note: "ok", speech: "ok", artifactSpecification: {} }),
        true,
      ),
    ).toEqual({
      ok: false,
      error: "OpenRouter build reply failed local schema validation: artifactSpecification",
    });

    const goodCreative = parseCreativeSessionReply(
      JSON.stringify({
        note: "test mineral chitin patrol",
        speech: "Testing chitin mineral patrol.",
        creativeSession: {
          name: "Ridge Patrol",
          icon: "✦",
          algorithm: "Inspect artifacts nearby, repair damage, then roam to new ground.",
          program: ["inspect-local", "repair-local", "roam"],
          ingredients: ["mineral", "chitin"],
          purpose: "combine inspection and upkeep on patrol",
        },
      }),
      false,
    );
    expect(goodCreative.ok).toBe(true);
    if (goodCreative.ok) expect(goodCreative.value.speech).toBeUndefined();

    const forbiddenPrimitive = parseCreativeSessionReply(
      JSON.stringify({
        note: "invalid mix",
        speech: "Invalid mix.",
        creativeSession: {
          name: "Bad Mix",
          icon: "✦",
          algorithm: "Attempt to invoke mix-local directly inside a user skill.",
          program: ["mix-local", "roam"],
          ingredients: ["mineral", "chitin"],
          purpose: "should fail primitive validation",
        },
      }),
      true,
    );
    expect(forbiddenPrimitive).toEqual({
      ok: false,
      error: "OpenRouter creative reply failed local schema validation: creativeSession",
    });
  });

  it("compacts World Diary evidence by dropping actionIds arrays and prioritizing milestones", () => {
    const events = [
      ...Array.from({ length: 50 }, (_, index) => ({
        tick: 100 + index,
        kind: "discovery",
        text: `Bot-${index} mapped a rich water seam`,
      })),
      ...Array.from({ length: 20 }, (_, index) => ({
        tick: 200 + index,
        kind: "decision",
        text: `Bot-${index} chose gather: gather: water`,
      })),
      { tick: 300, kind: "build", text: "Ada built Basalt Lattice at foundry" },
      { tick: 305, kind: "craft", text: "Ada crafted Ridge Patrol from mineral + chitin" },
      {
        tick: 310,
        kind: "decision",
        text: "Ada refined its harness: add memory: mineral at (4,5)",
      },
    ];
    const compact = compactWorldDiaryEvidence({
      startTick: 0,
      endTick: 3600,
      eventCounts: { discovery: 50, decision: 21, build: 1, craft: 1 },
      recentEvents: events,
      newActions: [],
      before: { tick: 0, actionIds: ["a", "b", "c"], artifacts: 10 },
      after: { tick: 3600, actionIds: ["a", "b", "c", "d"], artifacts: 12 },
      newestArtifacts: [],
    });
    expect((compact.before as Record<string, unknown>).actionIds).toBeUndefined();
    expect((compact.before as Record<string, unknown>).actionCount).toBe(3);
    expect((compact.after as Record<string, unknown>).actionCount).toBe(4);
    const notable = compact.notableEvents as string[];
    expect(notable.length).toBeLessThanOrEqual(30);
    expect(notable.some((line) => line.includes("Ada built Basalt Lattice"))).toBe(true);
    expect(notable.some((line) => line.includes("Ada refined its harness"))).toBe(true);
    expect(
      notable.filter((line) => line.includes("mapped a rich water seam")).length,
    ).toBeLessThanOrEqual(4);
  });
});
