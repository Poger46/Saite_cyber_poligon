import { posix as path } from "node:path";

export const DEFAULT_LIMITS = Object.freeze({
  outgoingPerPlayer: 3,
  incomingPerNode: 3,
  incomingPerCorporation: 6,
  interactivePerPlayer: 3,
  reconnectSeconds: 10,
});

export const UPGRADE_TYPES = Object.freeze(["firewall", "intrusion_detection", "encryption", "compute", "recovery"]);
export const SAFE_MINIGAMES = Object.freeze(["PACKET_ROUTE","MEMORY_PATCH","TRAFFIC_INTERCEPT","FIREWALL_RULES","EXPLOIT_CHAIN","MEMORY_RECOVERY","LOG_ANALYSIS","CRYPTO_VAULT","CONTROL_NODES","DDOS_DEFENSE","SOCIAL_ENGINEERING","MALWARE_PROCESS","TRACE_HUNT","DATA_EXFILTRATION","POWER_GRID","CORPORATE_OPERATION"]);

export const ITEM_CATALOG = Object.freeze({
  implants: [
    { code: "SYNAPSE_ACCELERATOR", name: "Синаптический ускоритель", slot: "NEURAL", credits: 2200, resources: { CIRCUIT: 3, NEURAL_GEL: 1 }, load: 3, effect: { attackTimeMultiplier: 0.9 } },
    { code: "ICE_REFLEX", name: "Рефлекс ICE", slot: "NEURAL", credits: 2300, resources: { CIRCUIT: 2, CRYO_CORE: 2 }, load: 3, effect: { defenseTimeMultiplier: 0.9 } },
    { code: "TRACE_FILTER", name: "Фильтр цифрового следа", slot: "OPTIC", credits: 1800, resources: { OPTIC_FIBER: 3 }, load: 2, effect: { traceReduction: 0.15 } },
    { code: "FORTRESS_LINK", name: "Интерфейс крепости", slot: "SPINE", credits: 3200, resources: { ALLOY: 4, CIRCUIT: 2 }, load: 4, effect: { defensePower: 0.12 } },
  ],
  scripts: [
    { code: "DECRYPT_PULSE", name: "Decrypt Pulse", role: "ATTACKER", credits: 1400, resources: { DATA_FRAGMENT: 3, CIRCUIT: 1 }, ram: 4, heat: 3, charges: 2, effect: { removeDefense: 1 } },
    { code: "GHOST_ROUTE", name: "Ghost Route", role: "ATTACKER", credits: 1700, resources: { DATA_FRAGMENT: 2, OPTIC_FIBER: 2 }, ram: 5, heat: 4, charges: 1, effect: { traceReduction: 0.25 } },
    { code: "ICE_WALL", name: "ICE Wall", role: "DEFENDER", credits: 1500, resources: { CRYO_CORE: 2, ALLOY: 1 }, ram: 4, heat: 2, charges: 2, effect: { blockAction: 1 } },
    { code: "ROLLBACK", name: "Rollback", role: "DEFENDER", credits: 1900, resources: { RECOVERY_CELL: 2, DATA_FRAGMENT: 2 }, ram: 6, heat: 4, charges: 1, effect: { rollbackProgress: 1 } },
  ],
});

export const CLI_COMMANDS = Object.freeze([
  "help", "whoami", "status", "corporation", "nodes", "incidents", "focus", "ls", "cd", "pwd", "cat",
  "connect", "respond", "block", "buy_server", "upgrade", "watchlist", "clear", "exit",
]);

export function parseCli(input) {
  const source = String(input || "").trim();
  if (!source) return { command: "", args: [] };
  if (source.length > 512 || /[;&|`$<>\\]/.test(source)) throw Object.assign(new Error("Недопустимые символы в команде"), { code: "CLI_INVALID" });
  const [raw, ...args] = source.split(/\s+/);
  const command = raw.toLowerCase();
  if (!CLI_COMMANDS.includes(command)) throw Object.assign(new Error(`Неизвестная команда: ${command}`), { code: "CLI_UNKNOWN" });
  return { command, args: args.slice(0, 8) };
}

export function normalizeUpgrades(value = {}) {
  return Object.fromEntries(UPGRADE_TYPES.map((key) => {
    const level = Math.max(0, Math.trunc(Number(value?.[key]) || 0));
    if (!Number.isSafeInteger(level)) throw new RangeError("Invalid server upgrade level");
    return [key, level];
  }));
}

export function difficultyRating(node = {}) {
  const upgrades = normalizeUpgrades(node.upgrades);
  const base = Number(node.baseDifficultyRating || node.difficulty_rating || (Number(node.difficulty || 1) * 20 - 10));
  return Math.max(1, Math.min(100, Math.round(base + upgrades.firewall * 3 + upgrades.intrusion_detection * 3 + upgrades.encryption * 4 + upgrades.recovery * 2)));
}

export function difficultyTier(rating) {
  return Math.max(1, Math.min(5, Math.ceil(Number(rating) / 20)));
}

export function calculateReward({ baseCredits, baseExperience, difficulty = 1, performance = 1, threat = 1, antiFarm = 1 }) {
  const tier = Math.max(1, Math.min(5, Number(difficulty) || 1));
  const difficultyMultiplier = [0, 0.8, 1, 1.2, 1.5, 1.9][tier];
  const performanceMultiplier = Math.max(0.75, Math.min(1.25, Number(performance) || 1));
  const threatMultiplier = Math.max(0.75, Math.min(1.5, Number(threat) || 1));
  const antiFarmMultiplier = Math.max(0, Math.min(1, Number(antiFarm)));
  const raw = Number(baseCredits || 0) * difficultyMultiplier * performanceMultiplier * threatMultiplier * antiFarmMultiplier;
  const credits = Math.max(0, Math.min(1_000_000, Math.round(raw)));
  const experience = Math.max(0, Math.min(100_000, Math.round(Number(baseExperience || 0) * difficultyMultiplier * performanceMultiplier)));
  return { credits, experience, breakdown: { baseCredits: Number(baseCredits || 0), baseExperience: Number(baseExperience || 0), difficultyTier: tier, difficultyMultiplier, performanceMultiplier, threatMultiplier, antiFarmMultiplier, rawCredits: raw, capped: credits !== Math.round(raw) } };
}

export function antiFarmMultiplier(recentWins) {
  return recentWins <= 0 ? 1 : recentWins === 1 ? 0.5 : 0;
}

export function validateSystemTemplate(input = {}) {
  const errors = [];
  const spawnMode = String(input.spawnMode || "INSTANCED_PER_PLAYER");
  if (!["INSTANCED_PER_PLAYER", "SHARED_CONCURRENT", "EXCLUSIVE"].includes(spawnMode)) errors.push("Недопустимый spawnMode");
  const stock = Number(input.globalStock ?? 0);
  const cooldown = Number(input.cooldownSeconds ?? 0);
  if (stock > 0 && cooldown <= 0) errors.push("При ограниченном запасе cooldown должен быть больше нуля");
  if (!Array.isArray(input.minigames) || !input.minigames.length) errors.push("Нужна хотя бы одна мини-игра");
  else if (input.minigames.some((mode) => !SAFE_MINIGAMES.includes(String(mode).toUpperCase()))) errors.push("Шаблон содержит неизвестную мини-игру");
  if (input.externalUrl || input.code || input.shell) errors.push("Произвольный код и внешние URL запрещены");
  return { valid: !errors.length, errors, spawnMode, expectedCredits: Number(input.credits || 0) * Math.max(1, stock || 1) };
}

export function findCatalogItem(kind, code) {
  const collection = ITEM_CATALOG[kind];
  if (!collection) return null;
  return collection.find((item) => item.code === String(code || "").toUpperCase()) || null;
}

export function scheduleAvailable(schedule = {}, now = new Date()) {
  if (!schedule || typeof schedule !== "object") return true;
  const current = now instanceof Date ? now : new Date(now);
  if (schedule.startsAt && current < new Date(schedule.startsAt)) return false;
  if (schedule.endsAt && current > new Date(schedule.endsAt)) return false;
  if (Array.isArray(schedule.utcWeekdays) && schedule.utcWeekdays.length && !schedule.utcWeekdays.includes(current.getUTCDay())) return false;
  return true;
}

export function safeVfsPath(current = "/", requested = ".") {
  const result = path.resolve(current || "/", requested || ".");
  return result.startsWith("/") ? result : `/${result}`;
}

export function defaultVfs(node = {}) {
  return {
    "/": { type: "directory", children: ["README.txt", "logs", "lore"] },
    "/README.txt": { type: "text", content: `${node.name || "SERVER"}\nТип: ${node.server_type || "UNKNOWN"}\nИгровая среда. Реальные данные отсутствуют.` },
    "/logs": { type: "directory", children: ["status.log"] },
    "/logs/status.log": { type: "text", content: "SYSTEM READY\nMONITORING ACTIVE\n" },
    "/lore": { type: "directory", children: ["fragment.txt"] },
    "/lore/fragment.txt": { type: "lore-link", content: "Фрагмент истории виртуальной корпорации." },
  };
}
