import { randomBytes } from "node:crypto";

const memoryTypes = new Set(["INFORMATION", "CLASSIFIED", "ARCHIVE", "RESEARCH"]);
const trafficTypes = new Set(["WALLET"]);
const firewallTypes = new Set(["INFRASTRUCTURE"]);
const packetGraph = { START: ["A1", "B1"], A1: ["C1", "D1"], B1: ["D1", "E1"], C1: ["F1"], D1: ["F1", "G1"], E1: ["G1"], F1: ["EXIT"], G1: ["EXIT"], EXIT: [] };
const firewallEdges = [
  { id: "HTTP", from: "START", to: "PUBLIC", service: "TCP/80", required: true },
  { id: "VPN", from: "START", to: "VPN", service: "UDP/1194", required: false },
  { id: "HEALTH", from: "PUBLIC", to: "HEALTH", service: "TCP/443", required: true },
  { id: "API", from: "PUBLIC", to: "APP", service: "TCP/8443", required: false },
  { id: "SSH", from: "VPN", to: "APP", service: "TCP/22", required: false },
  { id: "ADMIN", from: "PUBLIC", to: "TARGET", service: "TCP/9443", required: false },
  { id: "DATABASE", from: "APP", to: "TARGET", service: "TCP/5432", required: false },
  { id: "HEALTH_RETURN", from: "HEALTH", to: "PUBLIC", service: "TCP/443", required: true },
  { id: "APP_RETURN", from: "APP", to: "PUBLIC", service: "TCP/8443", required: true },
];

const scenarioModes = {
  EXPLOIT_CHAIN: { title: "ЦЕПОЧКА МОДУЛЕЙ", help: "Соедините вымышленные модули в указанном порядке совместимости.", attackCommand: "LINK_MODULE", defenseCommand: "PATCH_LINK", attackLabel: "Связать", defenseLabel: "Закрыть звено", steps: ["ENTRY адаптер", "TOKEN мост", "SANDBOX переход", "CORE интерфейс", "TARGET модуль"] },
  MEMORY_RECOVERY: { title: "ВОССТАНОВЛЕНИЕ ПАМЯТИ", help: "Восстановите блоки дампа и их синтетические контрольные суммы.", attackCommand: "RESTORE_BLOCK", defenseCommand: "SCRAMBLE_BLOCK", attackLabel: "Восстановить", defenseLabel: "Перемешать", steps: ["Блок 0x10 · CRC A7", "Блок 0x20 · CRC C4", "Блок 0x30 · CRC 91", "Блок 0x40 · CRC EF", "Блок 0x50 · CRC 5B"] },
  LOG_ANALYSIS: { title: "АНАЛИЗ ЖУРНАЛОВ", help: "Обработайте синтетическую временную линию и игровые аномалии.", attackCommand: "MASK_EVENT", defenseCommand: "CORRELATE_EVENT", attackLabel: "Замаскировать", defenseLabel: "Связать событие", steps: ["AUTH-17 необычный вход", "PROC-22 смена контекста", "NET-31 служебный канал", "FILE-44 виртуальный архив", "EXIT-52 завершение сессии"] },
  CRYPTO_VAULT: { title: "КРИПТОГРАФИЧЕСКИЙ СЕЙФ", help: "Примените последовательность вымышленных глифов — реальные ключи не используются.", attackCommand: "APPLY_GLYPH", defenseCommand: "ROTATE_GLYPH", attackLabel: "Применить глиф", defenseLabel: "Повернуть матрицу", steps: ["Глиф Δ-3", "Матрица Ω-8", "Кольцо Σ-2", "Призма λ-5", "Печать Φ-1"] },
  CONTROL_NODES: { title: "КОНТРОЛЬНЫЕ УЗЛЫ", help: "Последовательно закрепите контроль над вершинами учебного графа.", attackCommand: "CAPTURE_NODE", defenseCommand: "ISOLATE_NODE", attackLabel: "Захватить", defenseLabel: "Изолировать", steps: ["Ретранслятор ALPHA", "Узел BRAVO", "Коммутатор CHARLIE", "Узел DELTA", "Центр ECHO"] },
  DDOS_DEFENSE: { title: "УПРАВЛЕНИЕ НАГРУЗКОЙ", help: "Распределяйте только абстрактные единицы нагрузки; сетевой трафик не создаётся.", attackCommand: "PUSH_LOAD", defenseCommand: "FILTER_FLOW", attackLabel: "Направить нагрузку", defenseLabel: "Фильтровать", steps: ["Канал API", "Канал MEDIA", "Канал SYNC", "Канал BACKUP", "Балансировщик CORE"] },
  SOCIAL_ENGINEERING: { title: "СОЦИАЛЬНАЯ ИНЖЕНЕРИЯ", help: "Все профили и реплики вымышлены. Выберите логичную последовательность диалога.", attackCommand: "SELECT_REPLY", defenseCommand: "FLAG_SIGNAL", attackLabel: "Выбрать реплику", defenseLabel: "Отметить признак", steps: ["Уточнить контекст заявки", "Сослаться на вымышленный регламент", "Подтвердить роль персонажа", "Запросить игровой маркер", "Завершить сценарий"] },
  MALWARE_PROCESS: { title: "ВИРТУАЛЬНЫЙ ПРОЦЕСС", help: "Работайте с безопасным графом игровых процессов — код ОС не запускается.", attackCommand: "SPAWN_LINK", defenseCommand: "QUARANTINE_PROCESS", attackLabel: "Связать процесс", defenseLabel: "Изолировать", steps: ["sim-loader", "sim-worker", "sim-proxy", "sim-cache", "sim-control"] },
  TRACE_HUNT: { title: "ЦИФРОВЫЕ СЛЕДЫ", help: "Соберите или скройте только синтетические фрагменты игрового следа.", attackCommand: "HIDE_TRACE", defenseCommand: "CORRELATE_TRACE", attackLabel: "Скрыть след", defenseLabel: "Коррелировать", steps: ["Маркер времени", "Игровой fingerprint", "ID виртуального процесса", "Фрагмент маршрута", "Метка сессии"] },
  DATA_EXFILTRATION: { title: "ЭВАКУАЦИЯ ДАННЫХ", help: "Переместите виртуальные блоки через каналы заданной ёмкости; файлы устройства не читаются.", attackCommand: "TRANSFER_BLOCK", defenseCommand: "CLOSE_CHANNEL", attackLabel: "Передать блок", defenseLabel: "Закрыть канал", steps: ["Блок DATA-A · 2u", "Блок DATA-B · 3u", "Блок DATA-C · 1u", "Блок DATA-D · 4u", "Контрольный блок · 1u"] },
  POWER_GRID: { title: "ЭНЕРГОСИСТЕМА", help: "Перенаправьте абстрактную мощность, не допустив виртуальной перегрузки.", attackCommand: "ROUTE_POWER", defenseCommand: "STABILIZE_NODE", attackLabel: "Подать энергию", defenseLabel: "Стабилизировать", steps: ["Генератор G1", "Шина B2", "Преобразователь T3", "Контур C4", "Целевой модуль M5"] },
  CORPORATE_OPERATION: { title: "КОМАНДНАЯ ОПЕРАЦИЯ", help: "Выполните согласованную цепочку корпоративных подзадач; вклад сохраняется в инциденте.", attackCommand: "COMPLETE_TASK", defenseCommand: "COUNTER_TASK", attackLabel: "Завершить задачу", defenseLabel: "Контрмера", steps: ["Разведка сегмента", "Получение доступа", "Удержание канала", "Извлечение ресурса", "Сокрытие операции"] },
};

const missionPlans = {
  INFORMATION: [
    ["PACKET_ROUTE", "Поиск маршрута", "Найдите сетевой путь к информационному узлу"],
    ["LOG_ANALYSIS", "Анализ журналов", "Обработайте синтетическую временную линию"],
    ["MEMORY_RECOVERY", "Извлечение данных", "Восстановите блоки информационного массива"],
  ],
  WALLET: [
    ["FIREWALL_RULES", "Доступ к шлюзу", "Пройдите сегментацию платёжной сети"],
    ["CRYPTO_VAULT", "Открытие сейфа", "Примените последовательность вымышленных глифов"],
    ["DATA_EXFILTRATION", "Вывод средств", "Передайте виртуальные финансовые блоки"],
  ],
  CLASSIFIED: [
    ["EXPLOIT_CHAIN", "Цепочка доступа", "Соберите совместимые игровые модули"],
    ["SOCIAL_ENGINEERING", "Контекст допуска", "Пройдите сценарий с вымышленным персонажем"],
    ["TRACE_HUNT", "Работа со следами", "Обработайте синтетические артефакты"],
    ["MEMORY_PATCH", "Расшифровка досье", "Восстановите фрагменты документа"],
    ["CORPORATE_OPERATION", "Командный этап", "Завершите согласованную операцию корпорации"],
  ],
  COMPONENTS: [
    ["CONTROL_NODES", "Поиск склада", "Закрепите контроль над узлами доставки"],
    ["POWER_GRID", "Питание склада", "Подайте энергию к целевым модулям"],
    ["MEMORY_RECOVERY", "Получение компонентов", "Восстановите управляющий массив"],
  ],
  RESEARCH: [
    ["TRAFFIC_INTERCEPT", "Сбор телеметрии", "Перехватите последовательность исследовательских данных"],
    ["MALWARE_PROCESS", "Анализ процессов", "Пройдите безопасный граф виртуальных процессов"],
    ["EXPLOIT_CHAIN", "Восстановление прототипа", "Соберите цепочку исследовательских модулей"],
  ],
  INFRASTRUCTURE: [
    ["DDOS_DEFENSE", "Нагрузка на контур", "Распределите абстрактную нагрузку по каналам"],
    ["FIREWALL_RULES", "Доступ к контуру", "Пройдите межсетевой экран к управляющей зоне"],
    ["CONTROL_NODES", "Контроль инфраструктуры", "Закрепите узлы управляющего графа"],
  ],
  ARCHIVE: [
    ["LOG_ANALYSIS", "Поиск ячейки", "Найдите нужные события в журнале архива"],
    ["CRYPTO_VAULT", "Доступ к хранилищу", "Откройте синтетический криптосейф"],
    ["DATA_EXFILTRATION", "Передача архива", "Выведите разрешённые виртуальные блоки"],
    ["MEMORY_PATCH", "Сбор архива", "Восстановите архив из фрагментов"],
  ],
  DECOY: [
    ["TRACE_HUNT", "Проверка источника", "Проследите синтетические маркеры сигнала"],
    ["SOCIAL_ENGINEERING", "Проверка контекста", "Распознайте вымышленный сценарий взаимодействия"],
    ["MALWARE_PROCESS", "Проверка подлинности", "Исследуйте граф виртуальных процессов"],
  ],
};

const normalize = (value) => String(value || "").trim().toUpperCase();
const randomHex = (bytes = 2) => randomBytes(bytes).toString("hex").toUpperCase();
const choose = (items) => items[randomBytes(1)[0] % items.length];
const decoySignature = (syncCode) => {
  const value = (Number.parseInt(syncCode, 16) ^ 0xFF).toString(16).padStart(2, "0").toUpperCase();
  return value === syncCode ? "00" : value;
};
function gameFail(status, code, message) { const error = new Error(message); error.status = status; error.code = code; throw error; }

function trafficGame(difficulty, durationSeconds) {
  const syncCode = randomHex(1);
  const required = 2 + difficulty;
  const packets = [];
  for (let sequence = 1; sequence <= required; sequence += 1) {
    packets.push({ id: `P${sequence}-${randomHex(1)}`, sequence, channel: 1 + randomBytes(1)[0] % 4, signature: syncCode, captured: false });
    packets.push({ id: `D${sequence}-${randomHex(1)}`, sequence, channel: 1 + randomBytes(1)[0] % 4, signature: decoySignature(syncCode), captured: false });
  }
  return {
    type: "TRAFFIC_INTERCEPT", durationSeconds,
    state: { syncCode, packets, nextSequence: 1, required, captured: [], alerts: 0, decoysInjected: 0, reroutes: 0, attackerMoves: 0, aiActions: 0, lastEvent: "Traffic mirror synchronized" },
  };
}

function firewallGame(durationSeconds) {
  return {
    type: "FIREWALL_RULES", durationSeconds,
    state: { edges: firewallEdges.map((edge) => ({ ...edge, blocked: false })), position: "START", deniedHits: 0, outages: 0, ruleChanges: 0, attackerMoves: 0, aiActions: 0, lastEvent: "Firewall policy loaded" },
  };
}

function scenarioGame(mode, difficulty, durationSeconds) {
  const config = scenarioModes[mode];
  const required = Math.min(config.steps.length, 3 + Math.floor(difficulty / 2));
  return {
    type: mode,
    durationSeconds,
    state: {
      modeTitle: config.title,
      help: config.help,
      attackCommand: config.attackCommand,
      defenseCommand: config.defenseCommand,
      attackLabel: config.attackLabel,
      defenseLabel: config.defenseLabel,
      objectives: config.steps.slice(0, required).map((label, index) => ({ id: `S${index + 1}`, order: index, label, completed: false, fortified: false })),
      required,
      nextStep: 0,
      attackScore: 0,
      defenseScore: 0,
      mistakes: 0,
      attackerMoves: 0,
      aiActions: 0,
      serverSequence: 0,
      rulesVersion: "1.0",
      lastEvent: `${config.title}: сценарий загружен`,
    },
  };
}

function gameByMode(mode, difficulty, durationSeconds) {
  if (mode === "TRAFFIC_INTERCEPT") return trafficGame(difficulty, durationSeconds);
  if (mode === "FIREWALL_RULES") return firewallGame(durationSeconds);
  if (scenarioModes[mode]) return scenarioGame(mode, difficulty, durationSeconds);
  if (mode === "MEMORY_PATCH") {
    const targets = Array.from({ length: 2 + difficulty }, (_, index) => ({ offset: `0x${(0x10 + index * 0x10 + randomBytes(1)[0] % 8).toString(16).toUpperCase()}`, value: randomHex(1), patched: false }));
    return { type: "MEMORY_PATCH", durationSeconds, state: { targets, errors: 0, disruptions: 0, attackerMoves: 0, aiActions: 0, lastEvent: "Memory dump generated" } };
  }
  return { type: "PACKET_ROUTE", durationSeconds, state: { graph: packetGraph, position: "START", blocked: [], blockHits: 0, attackerMoves: 0, aiActions: 0, lastEvent: "Packet injected at START" } };
}

export function createGameMode(mode, difficulty = 3) {
  const normalizedMode = normalize(mode);
  const supported = ["MEMORY_PATCH", "PACKET_ROUTE", "TRAFFIC_INTERCEPT", "FIREWALL_RULES", ...Object.keys(scenarioModes)];
  if (!supported.includes(normalizedMode)) gameFail(400, "UNKNOWN_MINIGAME", "Неизвестный режим мини-игры");
  return gameByMode(normalizedMode, difficulty, Math.max(55, 115 - difficulty * 10));
}

export function createMinigame(serverType, difficulty) {
  const durationSeconds = Math.max(55, 115 - difficulty * 10);
  if (trafficTypes.has(serverType)) return gameByMode("TRAFFIC_INTERCEPT", difficulty, durationSeconds);
  if (firewallTypes.has(serverType)) return gameByMode("FIREWALL_RULES", difficulty, durationSeconds);
  if (memoryTypes.has(serverType)) return gameByMode("MEMORY_PATCH", difficulty, durationSeconds);
  return gameByMode("PACKET_ROUTE", difficulty, durationSeconds);
}

export function createMission(serverType, difficulty) {
  const plan = missionPlans[serverType] || [[createMinigame(serverType, difficulty).type, "Проникновение", "Доберитесь до целевого ресурса"]];
  const durationSeconds = Math.max(70, 130 - difficulty * 10);
  const game = gameByMode(plan[0][0], difficulty, durationSeconds);
  game.state.mission = { serverType, currentStage: 0, stages: plan.map(([type, title, objective]) => ({ type, title, objective })), completed: [] };
  return game;
}

export function nextMissionStage(game, difficulty) {
  const mission = game.mission;
  if (!mission || mission.currentStage + 1 >= mission.stages.length) return null;
  const current = mission.stages[mission.currentStage];
  const currentStage = mission.currentStage + 1;
  const durationSeconds = Math.max(70, 130 - difficulty * 10);
  const next = gameByMode(mission.stages[currentStage].type, difficulty, durationSeconds);
  next.state.mission = { ...mission, currentStage, completed: [...mission.completed, current.title] };
  if (game.aiDefense === true) next.state.aiDefense = true;
  return next;
}

function stageProgress(type, game) {
  if (type === "MEMORY_PATCH") return { attack: Math.round(game.targets.filter((target) => target.patched).length / game.targets.length * 100), defense: Math.min(99, game.errors * 20 + game.disruptions * 10) };
  if (type === "PACKET_ROUTE") {
    const depth = { START: 0, A1: 25, B1: 25, C1: 50, D1: 50, E1: 50, F1: 75, G1: 75, EXIT: 100 };
    return { attack: depth[game.position] || 0, defense: Math.min(99, game.blockHits * 34) };
  }
  if (type === "TRAFFIC_INTERCEPT") return { attack: Math.round(game.captured.length / game.required * 100), defense: Math.min(99, game.alerts * 34 + game.decoysInjected * 5) };
  if (type === "FIREWALL_RULES") {
    const depth = { START: 0, PUBLIC: 30, VPN: 30, APP: 65, HEALTH: 0, TARGET: 100 };
    return { attack: game.outages >= 2 ? 100 : depth[game.position] || 0, defense: Math.min(99, game.deniedHits * 34 + game.ruleChanges * 5) };
  }
  if (scenarioModes[type]) return { attack: Math.round(game.attackScore / game.required * 100), defense: Math.min(99, Math.round(game.defenseScore / Math.max(4, game.required * 2) * 100)) };
  return { attack: 0, defense: 0 };
}

export function gameProgress(type, game) {
  const progress = stageProgress(type, game);
  if (!game.mission) return progress;
  const total = game.mission.stages.length;
  return { attack: Math.round((game.mission.currentStage * 100 + progress.attack) / total), defense: progress.defense };
}

function injectTrafficDecoy(game) {
  game.packets.push({ id: `X${game.nextSequence}-${randomHex(1)}`, sequence: game.nextSequence, channel: 1 + randomBytes(1)[0] % 4, signature: decoySignature(game.syncCode), captured: false });
  game.decoysInjected += 1;
}

export function applyAiDefense(incident, game) {
  const difficulty = incident.difficulty_snapshot;
  const interval = Math.max(2, 7 - difficulty);
  if (game.attackerMoves % interval !== 0) return;
  game.aiActions += 1;
  if (incident.minigame_type === "MEMORY_PATCH") {
    const patched = game.targets.filter((target) => target.patched);
    const unpatched = game.targets.filter((target) => !target.patched);
    if (difficulty >= 4 && game.aiActions % 2 === 0 && patched.length) {
      const target = choose(patched); target.patched = false; game.disruptions += 1; game.lastEvent = `AI injected an error at ${target.offset}`;
    } else if (unpatched.length) {
      const target = choose(unpatched); target.offset = `0x${randomHex(1)}`; game.disruptions += 1; game.lastEvent = "AI scrambled the memory map";
    }
  } else if (incident.minigame_type === "PACKET_ROUTE") {
    const candidates = (game.graph[game.position] || []).filter((node) => node !== "EXIT");
    game.blocked = candidates.length ? [choose(candidates)] : [];
    if (game.blocked.length) game.lastEvent = `AI blocked port ${game.blocked[0]}`;
  } else if (incident.minigame_type === "TRAFFIC_INTERCEPT") {
    if (game.aiActions % 2 === 0) {
      for (const packet of game.packets.filter((item) => !item.captured)) packet.channel = 1 + randomBytes(1)[0] % 4;
      game.reroutes += 1; game.lastEvent = "AI rerouted the traffic mirror";
    } else {
      injectTrafficDecoy(game); game.lastEvent = `AI injected a decoy for sequence ${game.nextSequence}`;
    }
  } else if (incident.minigame_type === "FIREWALL_RULES") {
    const candidates = game.edges.filter((edge) => edge.from === game.position && !edge.required && !edge.blocked);
    if (candidates.length) {
      const edge = choose(candidates); edge.blocked = true; game.ruleChanges += 1; game.lastEvent = `AI denied ${edge.id} ${edge.service}`;
    }
  } else if (scenarioModes[incident.minigame_type]) {
    const current = game.objectives[game.nextStep];
    const completed = [...game.objectives].reverse().find((item) => item.completed);
    if (current && !current.fortified) {
      current.fortified = true;
      game.defenseScore += 1;
      game.lastEvent = `AI: контрмера установлена на ${current.id}`;
    } else if (completed) {
      for (const item of game.objectives.filter((entry) => entry.order >= completed.order)) { item.completed = false; item.fortified = false; }
      game.nextStep = completed.order;
      game.attackScore = game.objectives.filter((item) => item.completed).length;
      game.defenseScore += 1;
      game.lastEvent = `AI: этап ${completed.id} откачен`;
    }
  }
}

function applyMemory(game, role, command, data) {
  if (role === "ATTACKER") {
    if (command !== "PATCH") gameFail(400, "INVALID_COMMAND", "Атакующий использует PATCH");
    const offset = normalize(data.offset); const value = normalize(data.value); const target = game.targets.find((item) => normalize(item.offset) === offset && !item.patched);
    game.attackerMoves += 1;
    if (target && normalize(target.value) === value) { target.patched = true; game.lastEvent = `PATCH ${target.offset} ${target.value}: OK`; return { success: true, message: "Участок памяти исправлен" }; }
    game.errors += 1; game.lastEvent = `PATCH ${offset}: ACCESS VIOLATION`; return { success: false, message: "Неверное смещение или значение" };
  }
  if (!["SCRAMBLE", "INJECT_ERROR"].includes(command)) gameFail(400, "INVALID_COMMAND", "Защитник использует SCRAMBLE или INJECT_ERROR");
  const candidates = command === "INJECT_ERROR" ? game.targets.filter((target) => target.patched) : game.targets.filter((target) => !target.patched);
  if (!candidates.length) gameFail(409, "ACTION_NOT_AVAILABLE", "Нет подходящей цели для команды");
  const target = choose(candidates); if (command === "INJECT_ERROR") target.patched = false; else target.offset = `0x${randomHex(1)}`;
  game.disruptions += 1; game.lastEvent = `${command}: ${target.offset}`;
  return { success: true, message: command === "INJECT_ERROR" ? "Исправление атакующего отменено" : "Карта памяти перемешана" };
}

function applyPacket(game, role, command, data) {
  if (role === "ATTACKER") {
    if (command !== "ROUTE") gameFail(400, "INVALID_COMMAND", "Атакующий использует ROUTE");
    const node = normalize(data.node); const allowed = game.graph[game.position] || []; game.attackerMoves += 1;
    if (!allowed.includes(node)) { game.lastEvent = `ROUTE ${node}: INVALID`; return { success: false, message: "Такого перехода нет" }; }
    if (game.blocked.includes(node)) { game.blockHits += 1; game.lastEvent = `ROUTE ${node}: BLOCKED`; return { success: false, message: `Порт ${node} заблокирован` }; }
    game.position = node; game.blocked = []; game.lastEvent = `ROUTE -> ${node}`; return { success: true, message: `Пакет перемещён в ${node}` };
  }
  if (command !== "BLOCK") gameFail(400, "INVALID_COMMAND", "Защитник использует BLOCK");
  const node = normalize(data.node); if (!Object.hasOwn(game.graph, node) || ["START", "EXIT", game.position].includes(node)) gameFail(400, "INVALID_NODE", "Этот узел нельзя заблокировать");
  game.blocked = [node]; game.lastEvent = `BLOCK ${node}`; return { success: true, message: `Порт ${node} заблокирован` };
}

function applyTraffic(game, role, command, data) {
  if (role === "ATTACKER") {
    if (command !== "CAPTURE") gameFail(400, "INVALID_COMMAND", "Атакующий использует CAPTURE");
    const packetId = normalize(data.packetId); const packet = game.packets.find((item) => normalize(item.id) === packetId && !item.captured); game.attackerMoves += 1;
    if (packet && packet.sequence === game.nextSequence && packet.signature === game.syncCode) {
      packet.captured = true; game.captured.push(packet.id); game.nextSequence += 1; game.lastEvent = `CAPTURE ${packet.id}: VERIFIED`; return { success: true, message: "Пакет принят в правильной последовательности" };
    }
    game.alerts += 1; game.lastEvent = `CAPTURE ${packetId}: SIGNATURE MISMATCH`; return { success: false, message: "Неверная подпись или порядок пакета" };
  }
  if (!["INJECT_DECOY", "REROUTE"].includes(command)) gameFail(400, "INVALID_COMMAND", "Защитник использует INJECT_DECOY или REROUTE");
  if (command === "INJECT_DECOY") { injectTrafficDecoy(game); game.lastEvent = `DECOY injected for sequence ${game.nextSequence}`; return { success: true, message: "Ложный пакет добавлен" }; }
  for (const packet of game.packets.filter((item) => !item.captured)) packet.channel = 1 + randomBytes(1)[0] % 4;
  game.reroutes += 1; game.lastEvent = "Traffic channels rerouted"; return { success: true, message: "Каналы трафика изменены" };
}

function applyFirewall(game, role, command, data) {
  const edgeId = normalize(data.edgeId); const edge = game.edges.find((item) => item.id === edgeId);
  if (!edge) gameFail(400, "INVALID_EDGE", "Правило или соединение не найдено");
  if (role === "ATTACKER") {
    if (command !== "CONNECT") gameFail(400, "INVALID_COMMAND", "Атакующий использует CONNECT");
    game.attackerMoves += 1;
    if (edge.from !== game.position) { game.lastEvent = `CONNECT ${edge.id}: INVALID ORIGIN`; return { success: false, message: "Соединение недоступно из текущей зоны" }; }
    if (edge.blocked) { game.deniedHits += 1; game.lastEvent = `CONNECT ${edge.id}: DENIED`; return { success: false, message: "Соединение отклонено межсетевым экраном" }; }
    game.position = edge.to; game.lastEvent = `CONNECT ${edge.id}: ${edge.to}`; return { success: true, message: `Переход в зону ${edge.to}` };
  }
  if (!["DENY", "ALLOW"].includes(command)) gameFail(400, "INVALID_COMMAND", "Защитник использует DENY или ALLOW");
  if (command === "DENY" && edge.required) { game.outages += 1; game.lastEvent = `DENY ${edge.id}: SLA VIOLATION`; return { success: false, message: "Нельзя блокировать обязательный легитимный поток" }; }
  edge.blocked = command === "DENY"; game.ruleChanges += 1; game.lastEvent = `${command} ${edge.id} ${edge.service}`;
  return { success: true, message: command === "DENY" ? "Запрещающее правило применено" : "Разрешающее правило применено" };
}

function applyScenario(type, game, role, command, data) {
  const config = scenarioModes[type];
  const itemId = normalize(data.itemId);
  const item = game.objectives.find((entry) => entry.id === itemId);
  if (!item) gameFail(400, "INVALID_OBJECTIVE", "Элемент сценария не найден");
  game.serverSequence += 1;
  if (role === "ATTACKER") {
    if (command !== config.attackCommand) gameFail(400, "INVALID_COMMAND", `Атакующий использует ${config.attackCommand}`);
    game.attackerMoves += 1;
    if (item.order !== game.nextStep || item.completed) {
      game.mistakes += 1; game.defenseScore += 1; game.lastEvent = `${command} ${item.id}: нарушена последовательность`;
      return { success: false, message: "Нарушена последовательность этапов" };
    }
    if (item.fortified) {
      item.fortified = false; game.mistakes += 1; game.defenseScore += 1; game.lastEvent = `${command} ${item.id}: контрмера остановила действие`;
      return { success: false, message: "Действие остановлено контрмерой; защита на этапе снята" };
    }
    item.completed = true; game.nextStep += 1; game.attackScore += 1; game.lastEvent = `${command} ${item.id}: OK`;
    return { success: true, message: `${config.attackLabel}: этап выполнен` };
  }
  if (command !== config.defenseCommand) gameFail(400, "INVALID_COMMAND", `Защитник использует ${config.defenseCommand}`);
  const latest = [...game.objectives].reverse().find((entry) => entry.completed);
  if (item.completed) {
    if (latest?.id !== item.id) gameFail(409, "ACTION_NOT_AVAILABLE", "Можно отменить только последний завершённый этап");
    item.completed = false; item.fortified = true; game.nextStep = item.order; game.attackScore = Math.max(0, game.attackScore - 1); game.defenseScore += 1; game.lastEvent = `${command} ${item.id}: этап откачен`;
    return { success: true, message: `${config.defenseLabel}: прогресс атакующего уменьшен` };
  }
  if (item.order !== game.nextStep) gameFail(409, "ACTION_NOT_AVAILABLE", "Контрмера доступна только для текущего этапа");
  if (item.fortified) gameFail(409, "ACTION_NOT_AVAILABLE", "Контрмера уже установлена");
  item.fortified = true; game.defenseScore += 1; game.lastEvent = `${command} ${item.id}: контрмера активна`;
  return { success: true, message: `${config.defenseLabel}: текущий этап защищён` };
}

export function applyMinigameAction(incident, game, role, data) {
  const command = normalize(data.command); let result;
  if (incident.minigame_type === "MEMORY_PATCH") result = applyMemory(game, role, command, data);
  else if (incident.minigame_type === "PACKET_ROUTE") result = applyPacket(game, role, command, data);
  else if (incident.minigame_type === "TRAFFIC_INTERCEPT") result = applyTraffic(game, role, command, data);
  else if (incident.minigame_type === "FIREWALL_RULES") result = applyFirewall(game, role, command, data);
  else if (scenarioModes[incident.minigame_type]) result = applyScenario(incident.minigame_type, game, role, command, data);
  else gameFail(409, "MINIGAME_NOT_INITIALIZED", "Мини-игра не инициализирована");
  const outcome = gameOutcome(incident.minigame_type, game);
  if (role === "ATTACKER" && (incident.owner_type === "SYSTEM" || game.aiDefense === true) && !outcome.attackWon && !outcome.defenseWon) applyAiDefense(incident, game);
  return { command, result };
}

export function gameOutcome(type, game) {
  if (type === "MEMORY_PATCH") return { attackWon: game.targets.every((target) => target.patched), defenseWon: false };
  if (type === "PACKET_ROUTE") return { attackWon: game.position === "EXIT", defenseWon: game.blockHits >= 3 };
  if (type === "TRAFFIC_INTERCEPT") return { attackWon: game.captured.length >= game.required, defenseWon: game.alerts >= 3 };
  if (type === "FIREWALL_RULES") return { attackWon: game.position === "TARGET" || game.outages >= 2, defenseWon: game.deniedHits >= 3 };
  if (scenarioModes[type]) return { attackWon: game.attackScore >= game.required, defenseWon: game.mistakes >= 3 || game.defenseScore >= Math.max(4, game.required * 2) };
  return { attackWon: false, defenseWon: false };
}

export const minigameCatalog = Object.freeze(["MEMORY_PATCH", "PACKET_ROUTE", "TRAFFIC_INTERCEPT", "FIREWALL_RULES", ...Object.keys(scenarioModes)]);
