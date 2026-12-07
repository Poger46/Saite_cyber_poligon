import test from "node:test";
import assert from "node:assert/strict";
import { applyMinigameAction, createGameMode, createMinigame, createMission, gameOutcome, gameProgress, minigameCatalog, nextMissionStage } from "../src/minigames.mjs";

const playerIncident = (type, difficulty = 3) => ({
  minigame_type: type,
  owner_type: "PLAYER",
  difficulty_snapshot: difficulty,
});

test("server types select all four minigames", () => {
  assert.equal(createMinigame("WALLET", 3).type, "TRAFFIC_INTERCEPT");
  assert.equal(createMinigame("INFRASTRUCTURE", 3).type, "FIREWALL_RULES");
  assert.equal(createMinigame("INFORMATION", 3).type, "MEMORY_PATCH");
  assert.equal(createMinigame("COMPONENTS", 3).type, "PACKET_ROUTE");
});

test("every server type has a logical multi-stage mission", () => {
  const expected = {
    INFORMATION: ["PACKET_ROUTE", "LOG_ANALYSIS", "MEMORY_RECOVERY"],
    WALLET: ["FIREWALL_RULES", "CRYPTO_VAULT", "DATA_EXFILTRATION"],
    CLASSIFIED: ["EXPLOIT_CHAIN", "SOCIAL_ENGINEERING", "TRACE_HUNT", "MEMORY_PATCH", "CORPORATE_OPERATION"],
    COMPONENTS: ["CONTROL_NODES", "POWER_GRID", "MEMORY_RECOVERY"],
    RESEARCH: ["TRAFFIC_INTERCEPT", "MALWARE_PROCESS", "EXPLOIT_CHAIN"],
    INFRASTRUCTURE: ["DDOS_DEFENSE", "FIREWALL_RULES", "CONTROL_NODES"],
    ARCHIVE: ["LOG_ANALYSIS", "CRYPTO_VAULT", "DATA_EXFILTRATION", "MEMORY_PATCH"],
    DECOY: ["TRACE_HUNT", "SOCIAL_ENGINEERING", "MALWARE_PROCESS"],
  };

  for (const [serverType, stages] of Object.entries(expected)) {
    let game = createMission(serverType, 2);
    assert.equal(game.type, stages[0]);
    assert.deepEqual(game.state.mission.stages.map((stage) => stage.type), stages);
    for (let index = 1; index < stages.length; index += 1) {
      game = nextMissionStage(game.state, 2);
      assert.equal(game.type, stages[index]);
      assert.equal(game.state.mission.currentStage, index);
    }
    assert.equal(nextMissionStage(game.state, 2), null);
  }
});

test("mission progress includes completed stages", () => {
  const first = createMission("CLASSIFIED", 2);
  assert.equal(gameProgress(first.type, first.state).attack, 0);
  const second = nextMissionStage(first.state, 2);
  assert.equal(gameProgress(second.type, second.state).attack, 20);
  const third = nextMissionStage(second.state, 2);
  assert.equal(gameProgress(third.type, third.state).attack, 40);
});

test("catalog contains all sixteen implemented modes", () => {
  assert.equal(minigameCatalog.length, 16);
  assert.equal(new Set(minigameCatalog).size, 16);
});

test("all twelve extended modes have a complete attacker path", () => {
  for (const type of minigameCatalog.slice(4)) {
    const incident = playerIncident(type);
    const game = createGameMode(type, 3).state;
    for (const item of game.objectives) {
      const action = applyMinigameAction(incident, game, "ATTACKER", { command: game.attackCommand, itemId: item.id });
      assert.equal(action.result.success, true, type);
    }
    assert.equal(gameOutcome(type, game).attackWon, true, type);
    assert.equal(gameProgress(type, game).attack, 100, type);
  }
});

test("all twelve extended modes support interactive defense", () => {
  for (const type of minigameCatalog.slice(4)) {
    const incident = playerIncident(type);
    const game = createGameMode(type, 2).state;
    for (let round = 0; round < 3; round += 1) {
      const item = game.objectives[game.nextStep];
      const defense = applyMinigameAction(incident, game, "DEFENDER", { command: game.defenseCommand, itemId: item.id });
      assert.equal(defense.result.success, true, type);
      const attack = applyMinigameAction(incident, game, "ATTACKER", { command: game.attackCommand, itemId: item.id });
      assert.equal(attack.result.success, false, type);
    }
    assert.equal(gameOutcome(type, game).defenseWon, true, type);
  }
});

test("AI takeover protects a player-owned server after defender timeout", () => {
  const incident = playerIncident("EXPLOIT_CHAIN", 5);
  const game = createGameMode("EXPLOIT_CHAIN", 5).state;
  game.aiDefense = true;
  for (const item of game.objectives.slice(0, 2)) applyMinigameAction(incident, game, "ATTACKER", { command: game.attackCommand, itemId: item.id });
  assert.equal(game.aiActions, 1);
  assert.equal(game.objectives[game.nextStep].fortified, true);
});

test("AI takeover remains active between mission stages", () => {
  const first = createMission("INFORMATION", 2);
  first.state.aiDefense = true;
  const second = nextMissionStage(first.state, 2);
  assert.equal(second.state.aiDefense, true);
});

test("maximum difficulty AI does not act on every attacker move", () => {
  const incident = { minigame_type: "MEMORY_PATCH", owner_type: "SYSTEM", difficulty_snapshot: 5 };
  const game = createMinigame("INFORMATION", 5).state;
  const target = game.targets[0];
  applyMinigameAction(incident, game, "ATTACKER", { command: "PATCH", offset: target.offset, value: target.value });
  assert.equal(game.aiActions, 0);
});

test("traffic interception accepts verified packets in sequence", () => {
  const incident = playerIncident("TRAFFIC_INTERCEPT");
  const game = createMinigame("WALLET", 3).state;

  while (!gameOutcome(incident.minigame_type, game).attackWon) {
    const packet = game.packets.find((item) => !item.captured && item.sequence === game.nextSequence && item.signature === game.syncCode);
    assert.ok(packet);
    const action = applyMinigameAction(incident, game, "ATTACKER", { command: "CAPTURE", packetId: packet.id });
    assert.equal(action.result.success, true);
  }

  assert.equal(game.captured.length, game.required);
  assert.equal(gameProgress(incident.minigame_type, game).attack, 100);
});

test("traffic interception gives defense victory after three bad captures", () => {
  const incident = playerIncident("TRAFFIC_INTERCEPT");
  const game = createMinigame("WALLET", 2).state;
  const decoy = game.packets.find((item) => item.sequence === game.nextSequence && item.signature !== game.syncCode);
  assert.ok(decoy);

  for (let attempt = 0; attempt < 3; attempt += 1) {
    const action = applyMinigameAction(incident, game, "ATTACKER", { command: "CAPTURE", packetId: decoy.id });
    assert.equal(action.result.success, false);
  }

  assert.equal(gameOutcome(incident.minigame_type, game).defenseWon, true);
});

test("traffic defender can inject a guaranteed invalid decoy and reroute packets", () => {
  const incident = playerIncident("TRAFFIC_INTERCEPT");
  const game = createMinigame("WALLET", 1).state;
  const previousLength = game.packets.length;

  applyMinigameAction(incident, game, "DEFENDER", { command: "INJECT_DECOY" });
  const injected = game.packets.at(-1);
  assert.equal(game.packets.length, previousLength + 1);
  assert.notEqual(injected.signature, game.syncCode);

  applyMinigameAction(incident, game, "DEFENDER", { command: "REROUTE" });
  assert.equal(game.reroutes, 1);
});

test("firewall attacker can use an allowed route to reach the target", () => {
  const incident = playerIncident("FIREWALL_RULES");
  const game = createMinigame("INFRASTRUCTURE", 3).state;

  for (const edgeId of ["HTTP", "ADMIN"]) {
    const action = applyMinigameAction(incident, game, "ATTACKER", { command: "CONNECT", edgeId });
    assert.equal(action.result.success, true);
  }

  assert.equal(game.position, "TARGET");
  assert.equal(gameOutcome(incident.minigame_type, game).attackWon, true);
});

test("firewall defense wins after three denied intrusion attempts", () => {
  const incident = playerIncident("FIREWALL_RULES");
  const game = createMinigame("INFRASTRUCTURE", 3).state;

  applyMinigameAction(incident, game, "ATTACKER", { command: "CONNECT", edgeId: "HTTP" });
  applyMinigameAction(incident, game, "DEFENDER", { command: "DENY", edgeId: "ADMIN" });
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const action = applyMinigameAction(incident, game, "ATTACKER", { command: "CONNECT", edgeId: "ADMIN" });
    assert.equal(action.result.success, false);
  }

  assert.equal(gameOutcome(incident.minigame_type, game).defenseWon, true);
});

test("blocking required firewall traffic causes an attacker victory through SLA failure", () => {
  const incident = playerIncident("FIREWALL_RULES");
  const game = createMinigame("INFRASTRUCTURE", 3).state;

  for (let attempt = 0; attempt < 2; attempt += 1) {
    const action = applyMinigameAction(incident, game, "DEFENDER", { command: "DENY", edgeId: "HTTP" });
    assert.equal(action.result.success, false);
  }

  assert.equal(game.outages, 2);
  assert.equal(gameOutcome(incident.minigame_type, game).attackWon, true);
});
