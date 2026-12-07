const base = process.env.BASE_URL || "http://127.0.0.1:8080";
const operatorToken = process.env.OPERATOR_TOKEN;
if (!operatorToken) throw new Error("OPERATOR_TOKEN is required");

async function call(path, { method = "GET", body, token, operator = false, expected } = {}) {
  const response = await fetch(base + path, { method, headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}), ...(operator ? { "x-operator-token": operatorToken } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const data = await response.json().catch(() => ({}));
  if (expected && response.status === expected) return data;
  if (!response.ok) throw new Error(`${method} ${path}: ${response.status} ${JSON.stringify(data)}`);
  return data;
}

async function currentIncident(token, id) {
  const state = await call("/api/v1/me", { token });
  return state.incidents.find((incident) => incident.id === id);
}

function attackerCommand(incident) {
  const game = incident.minigame_state;
  if (incident.minigame_type === "MEMORY_PATCH") {
    const target = game.targets.find((item) => !item.patched);
    return { command: "PATCH", offset: target.offset, value: target.value };
  }
  if (incident.minigame_type === "PACKET_ROUTE") {
    const next = game.graph[game.position].find((node) => !game.blocked.includes(node)) || game.graph[game.position][0];
    return { command: "ROUTE", node: next };
  }
  if (incident.minigame_type === "TRAFFIC_INTERCEPT") {
    const packet = game.packets.find((item) => !item.captured && item.sequence === game.nextSequence && item.signature === game.syncCode);
    return { command: "CAPTURE", packetId: packet.id };
  }
  if (incident.minigame_type === "FIREWALL_RULES") {
    const preferred = game.edges.find((edge) => edge.from === game.position && !edge.blocked && (edge.id === "ADMIN" || edge.id === "DATABASE")) || game.edges.find((edge) => edge.from === game.position && !edge.blocked && edge.to !== "HEALTH") || game.edges.find((edge) => edge.from === game.position && !edge.blocked);
    return { command: "CONNECT", edgeId: preferred.id };
  }
  if (game.attackCommand && Array.isArray(game.objectives)) {
    const objective = game.objectives.find((item) => item.order === game.nextStep);
    return { command: game.attackCommand, itemId: objective.id };
  }
  throw new Error(`Unsupported minigame ${incident.minigame_type}`);
}

async function solveMission(token, incidentId) {
  const visitedStages = [];
  for (let move = 0; move < 100; move += 1) {
    const incident = await currentIncident(token, incidentId);
    if (incident.finished_at) return { incident, visitedStages: [...new Set(visitedStages)] };
    const stage = incident.minigame_state.mission;
    visitedStages.push(`${stage.currentStage + 1}:${incident.minigame_type}`);
    await call(`/api/v1/incidents/${incidentId}/action`, { method: "POST", token, body: attackerCommand(incident) });
  }
  throw new Error(`Mission ${incidentId} did not finish`);
}

const suffix = Date.now().toString().slice(-8);
const health = await call("/api/v1/health");
if (health.version !== "1.11.0") throw new Error(`Wrong version ${health.version}`);

const login = `smoke_${suffix}`; const loginPassword = `SmokePass-${suffix}!`;
const registration = await call("/api/v1/auth/register", { method: "POST", body: { username: login, displayName: `Smoke-${suffix}`, password: loginPassword, clientPlatform: "smoke-register" } });
if (!registration.recoveryCode) throw new Error("Registration did not issue a recovery code");
const token = registration.accessToken;
await call("/api/v1/corporations", { method: "POST", token, body: { name: `SmokeCorp-${suffix}` } });
const initialRating = await call("/api/v1/leaderboard", { token });
if (!initialRating.some((row) => row.name === `SmokeCorp-${suffix}` && row.rank > 0 && Number.isFinite(row.score))) throw new Error("Corporation leaderboard entry missing");
const participant = await call(`/api/v1/operator/players/${registration.player.id}`, { operator: true });
if (participant.player.corporation_name !== `SmokeCorp-${suffix}` || participant.player.role !== "OWNER") throw new Error(`Participant corporation mismatch: ${JSON.stringify(participant.player)}`);

const missionTypes = ["INFORMATION", "WALLET", "CLASSIFIED", "COMPONENTS", "RESEARCH", "INFRASTRUCTURE", "ARCHIVE", "DECOY"];
const missionResults = {};
for (const serverType of missionTypes) {
  const node = await call("/api/v1/operator/system-nodes", { method: "POST", operator: true, body: { name: `Smoke-${serverType}-${suffix}`, serverType, difficulty: 1, credits: 101, experience: 11, rewardDescription: `Smoke ${serverType}`, terminalRequired: false } });
  const started = await call("/api/v1/incidents", { method: "POST", token, body: { targetNodeId: node.id } });
  const solved = await solveMission(token, started.id);
  if (solved.incident.winner_role !== "ATTACKER") throw new Error(`${serverType} winner mismatch`);
  missionResults[serverType] = solved.visitedStages;
  await call(`/api/v1/operator/system-nodes/${node.id}`, { method: "PATCH", operator: true, body: { status: "DISABLED" } });
}

const abortNode = await call("/api/v1/operator/system-nodes", { method: "POST", operator: true, body: { name: `SmokeAbort-${suffix}`, serverType: "ARCHIVE", difficulty: 2, credits: 222 } });
const abortStarted = await call("/api/v1/incidents", { method: "POST", token, body: { targetNodeId: abortNode.id } });
const abortResult = await call(`/api/v1/incidents/${abortStarted.id}/abort`, { method: "POST", token, body: {} });
if (abortResult.incident.state !== "ATTACK_ABORTED" || abortResult.incident.winner_role !== "ABORTED" || !abortResult.incident.finished_at || abortResult.reward !== null) throw new Error(`Abort mismatch: ${JSON.stringify(abortResult)}`);
await call(`/api/v1/operator/system-nodes/${abortNode.id}`, { method: "PATCH", operator: true, body: { status: "DISABLED" } });

const aiNode = await call("/api/v1/operator/system-nodes", { method: "POST", operator: true, body: { name: `SmokeAI-${suffix}`, serverType: "WALLET", difficulty: 5, credits: 999 } });
const aiIncident = await call("/api/v1/incidents", { method: "POST", token, body: { targetNodeId: aiNode.id } });
await call(`/api/v1/incidents/${aiIncident.id}/action`, { method: "POST", token, body: { command: "CONNECT", edgeId: "HTTP" } });
await call(`/api/v1/incidents/${aiIncident.id}/action`, { method: "POST", token, body: { command: "CONNECT", edgeId: "API" } });
for (let hit = 0; hit < 3; hit += 1) await call(`/api/v1/incidents/${aiIncident.id}/action`, { method: "POST", token, body: { command: "CONNECT", edgeId: "DATABASE" } });
const aiState = await currentIncident(token, aiIncident.id);
if (!aiState.finished_at || aiState.winner_role !== "SYSTEM") throw new Error(`AI defense mismatch: ${JSON.stringify(aiState)}`);
await call(`/api/v1/operator/system-nodes/${aiNode.id}`, { method: "PATCH", operator: true, body: { status: "DISABLED" } });

const defenderLogin = `smoke_def_${suffix}`; const defenderPassword = `SmokeDef-${suffix}!`;
const defenderRegistration = await call("/api/v1/auth/register", { method: "POST", body: { username: defenderLogin, displayName: `SmokeDef-${suffix}`, password: defenderPassword, clientPlatform: "smoke-defender-register" } });
const defenderToken = defenderRegistration.accessToken;
await call("/api/v1/corporations", { method: "POST", token: defenderToken, body: { name: `SmokeDefCorp-${suffix}` } });
const defenderState = await call("/api/v1/me", { token: defenderToken });
const defenderNode = defenderState.nodes.find((node) => node.corporation_id === defenderState.corporation.id);
const pvpIncident = await call("/api/v1/incidents", { method: "POST", token, body: { targetNodeId: defenderNode.id } });
let automatedDefense;
for (let attempt = 0; attempt < 15; attempt += 1) {
  automatedDefense = await currentIncident(token, pvpIncident.id);
  if (automatedDefense?.state === "MINIGAME" && automatedDefense.minigame_state?.aiDefense) break;
  await new Promise((resolve) => setTimeout(resolve, 1000));
}
if (automatedDefense?.state !== "MINIGAME" || !automatedDefense.minigame_state?.aiDefense) throw new Error(`AI takeover did not start: ${JSON.stringify(automatedDefense)}`);
await call(`/api/v1/incidents/${pvpIncident.id}/claim`, { method: "POST", token: defenderToken });
await call(`/api/v1/incidents/${pvpIncident.id}/abort`, { method: "POST", token: defenderToken, body: {}, expected: 403 });
const claimed = await currentIncident(token, pvpIncident.id);
if (claimed.minigame_state?.aiDefense) throw new Error("Human defender did not take control from AI");
for (let hit = 0; hit < 3; hit += 1) {
  const snapshot = await currentIncident(defenderToken, pvpIncident.id); const game = snapshot.minigame_state; const objective = game.objectives[game.nextStep];
  await call(`/api/v1/incidents/${pvpIncident.id}/action`, { method: "POST", token: defenderToken, body: { command: game.defenseCommand, itemId: objective.id } });
  await call(`/api/v1/incidents/${pvpIncident.id}/action`, { method: "POST", token, body: { command: game.attackCommand, itemId: objective.id } });
}
const pvpResult = await currentIncident(defenderToken, pvpIncident.id);
const defenderFinal = await call("/api/v1/me", { token: defenderToken }); const defenseReward = defenderFinal.rewards.find((reward) => reward.incident_id === pvpIncident.id);
if (claimed.minigame_type !== "DDOS_DEFENSE" || pvpResult.winner_role !== "DEFENDER" || !defenseReward?.metadata?.intel) throw new Error(`PvP defense mismatch: ${JSON.stringify({ pvpResult, defenseReward })}`);

console.log("SMOKE OK", { version: health.version, leaderboard: true, participantDetails: true, attackAbort: true, missions: missionResults, aiTakeover: true, humanTakeover: true, aiWinner: aiState.winner_role, pvpWinner: pvpResult.winner_role });
