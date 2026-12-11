import {placeAuctionBid,bidOutbox} from './bid-warning.mjs';
import { formatCredits } from "./credits.mjs";
import { hackPayout, splitHackCredits } from "./hack-payout.mjs";
import { createRefreshQueue, patchIncident, clientUUID, mergeProfile } from "./live-sync.mjs";
import { actionKey, mayManageNode, snapshotDrafts, restoreDrafts } from "./control-state.mjs";
import { graphMarkup, targetState } from "./graph-map.mjs";
let token = localStorage.getItem("hvdToken") || "";
let state = null;
let events = null;
let activeTab = ["#nodes","#trainingRaid"].includes(location.hash) ? "game" : sessionStorage.getItem("hvdTab") || "game";
let mapQuery = "";
let mapKind = "all";
let mapSelected = null;
let mapDrag = null;
let mapSignature = "";
let mapZoom = 1;
let mapOverview = true;

function applyGraphZoom(next, clientX, clientY) {
  const scroll=document.querySelector('#nodes .map-scroll'),canvas=scroll?.querySelector('.map-canvas');
  if(!canvas)return;
  const rect=scroll.getBoundingClientRect(),px=clientX==null?scroll.clientWidth/2:clientX-rect.left,py=clientY==null?scroll.clientHeight/2:clientY-rect.top;
  const x=(scroll.scrollLeft+px)/mapZoom,y=(scroll.scrollTop+py)/mapZoom;
  mapZoom=Math.max(.08,Math.min(2,next));
  canvas.style.transform=`scale(${mapZoom})`;canvas.style.setProperty('--graph-inverse',1/mapZoom);canvas.style.setProperty('--graph-node-scale',Math.min(2,1/mapZoom));
  canvas.classList.toggle('graph-dense',mapZoom<.55);
  canvas.classList.toggle('graph-overview',mapZoom<.8);
  canvas.parentElement.style.width=`${Number(canvas.dataset.width)*mapZoom}px`;canvas.parentElement.style.height=`${Number(canvas.dataset.height)*mapZoom}px`;
  scroll.scrollLeft=x*mapZoom-px;scroll.scrollTop=y*mapZoom-py;
  document.querySelector('.map-scale').textContent=`${Math.round(mapZoom*100)}%`;
}
function fitGraph(){
  const scroll=document.querySelector('#nodes .map-scroll'),canvas=scroll?.querySelector('.map-canvas');
  if(!canvas||!scroll.clientWidth||!scroll.clientHeight)return;
  applyGraphZoom(Math.min(1,(scroll.clientWidth-24)/Number(canvas.dataset.width),(scroll.clientHeight-75)/Number(canvas.dataset.height)));
  scroll.scrollLeft=0;scroll.scrollTop=0;mapOverview=true;
}
document.addEventListener('wheel',event=>{
  if(!event.target.closest('.map-scroll'))return;
  event.preventDefault();mapOverview=false;applyGraphZoom(mapZoom*Math.exp(-event.deltaY*.0015),event.clientX,event.clientY);
},{passive:false});
document.addEventListener('keydown',event=>{if(event.key==='Escape'){document.querySelector('.topology-card')?.classList.remove('graph-fullscreen');if(mapOverview)requestAnimationFrame(fitGraph);}});
let cliPath = "/";
let cliHistory = [];
let cliHistoryIndex = 0;
const clientDeviceId = localStorage.getItem("hvdDeviceId") || clientUUID();
localStorage.setItem("hvdDeviceId", clientDeviceId);
const $ = (selector) => document.querySelector(selector);
const esc = (value) => String(value ?? "").replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]);

async function api(path, options = {}) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 20000);
  try {
    const response = await fetch(`/api/v1${path}`, { ...options, signal: controller.signal, headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}), ...(options.headers || {}) } });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) { const error = new Error(data.error?.message || `HTTP ${response.status}`); error.status = response.status; error.code = data.error?.code; error.preview = data.preview; error.market = data.market; error.lotResult = data.lotResult; throw error; }
    return data;
  } catch (error) {
    if (error.name === "AbortError") throw new Error("Сервер не ответил вовремя. Проверьте результат операции перед повторной отправкой.");
    if (error instanceof TypeError) throw new Error("Нет связи с сервером. Проверьте подключение и результат операции перед повторной отправкой.");
    throw error;
  } finally { clearTimeout(timeout); }
}
let noticeTimer;
function notice(message, error = false) {
  clearTimeout(noticeTimer);
  const target = $("#notice"); target.setAttribute("role", error ? "alert" : "status");
  target.innerHTML = `<div class="${error ? "error" : "ok"}">${esc(message)}</div>`;
  noticeTimer = setTimeout(() => target.replaceChildren(), error ? 10000 : 5000);
}
const pendingActions = new Set(), dirtyControls = new Set();
const draftIds = new Set(["corpName","inviteName","nodeName","nodeTemplate","proposalType","proposalNode","proposalUpgrade","specialization"]);
for (const type of ["input","change"]) document.addEventListener(type,event=>{if(draftIds.has(event.target.id)||event.target.id?.startsWith("holding-units-"))dirtyControls.add(event.target.id);});
function syncPendingActions() {
  document.querySelectorAll("button[data-action]").forEach(button=>{
    const busy = pendingActions.has(actionKey(button.dataset.action,button));
    if (busy) {button.disabled=true;button.dataset.busy="true";button.setAttribute("aria-busy","true");}
    else if (button.dataset.busy) {button.disabled=false;delete button.dataset.busy;button.removeAttribute("aria-busy");}
  });
}
function button(label, action, attributes = "", style = "") { return `<button data-action="${action}" ${attributes} class="${style}">${esc(label)}</button>`; }
function secondsLeft(incident) { return incident.expires_at ? Math.max(0, Math.ceil((new Date(incident.expires_at) - Date.now()) / 1000)) : null; }
const incidentStateLabels = { DEFENDER_ALERTED: "Защитник уведомлён", MINIGAME: "Операция идёт", ATTACK_SUCCESS: "Атака успешна", DEFENSE_SUCCESS: "Атака отражена", ATTACK_ABORTED: "Прервана", CANCELLED_BY_OPERATOR: "Остановлена организатором" };
const minigameLabels = { MEMORY_PATCH: "Исправление памяти", PACKET_ROUTE: "Маршрутизация пакета", TRAFFIC_INTERCEPT: "Перехват трафика", FIREWALL_RULES: "Настройка межсетевого экрана", DDOS_DEFENSE: "Защита от DDoS" };
function incidentStateLabel(value) { return incidentStateLabels[value] || value || "Ожидание"; }
function minigameLabel(value) { return minigameLabels[value] || value || "Ожидание"; }
function showRecovery(selector, code, message = "Сохраните код в безопасном месте. После закрытия он больше не показывается.") {
  const target = $(selector); target.hidden = false;
  target.innerHTML = `<b>Код восстановления пароля</b><code>${esc(code)}</code><span>${esc(message)}</span>${button("Копировать", "copy-recovery", `data-code="${esc(code)}"`, "ghost small")}`;
}

function missionPanel(incident) {
  const mission = incident.minigame_state?.mission; if (!mission) return "";
  const stage = mission.stages[mission.currentStage];
  return `<div class="mission-panel"><div><b>Этап ${mission.currentStage + 1} из ${mission.stages.length}: ${esc(stage.title)}</b><span>${esc(stage.objective)}</span></div><div class="mission-steps">${mission.stages.map((item, index) => `<i class="${index < mission.currentStage ? "done" : index === mission.currentStage ? "active" : ""}" title="${esc(item.title)}">${index + 1}</i>`).join("")}</div></div>`;
}

function memoryGame(incident, role) {
  const game = incident.minigame_state || {}; const targets = game.targets || [];
  const dump = targets.map((target) => `<div class="memory-line ${target.patched ? "patched" : ""}"><code>${esc(target.offset)}: ${esc(target.value)}</code><span>${target.patched ? "PATCHED" : "VULNERABLE"}</span></div>`).join("");
  let controls = "";
  if (role === "ATTACKER") controls = targets.filter((target) => !target.patched).map((target) => button(`patch ${target.offset} ${target.value}`, "game-command", `data-id="${incident.id}" data-command="PATCH" data-offset="${target.offset}" data-value="${target.value}"`)).join("");
  if (role === "DEFENDER") controls = `${button("scramble", "game-command", `data-id="${incident.id}" data-command="SCRAMBLE"`)}${targets.some((target) => target.patched) ? button("inject_error", "game-command", `data-id="${incident.id}" data-command="INJECT_ERROR"`, "danger") : ""}`;
  return `<div class="terminal-game"><div class="terminal-head">MEMORY PATCHING · ${secondsLeft(incident)}s</div>${dump}<p class="event">&gt; ${esc(game.lastEvent || "READY")}</p><div class="actions">${controls}</div></div>`;
}
function packetGame(incident, role) {
  const game = incident.minigame_state || {}; const next = game.graph?.[game.position] || []; const blocked = game.blocked || [];
  const graph = Object.entries(game.graph || {}).map(([from, to]) => `<span class="route ${from === game.position ? "current" : ""}">${esc(from)} → ${esc(to.join(" | ") || "END")}</span>`).join("");
  let controls = "";
  if (role === "ATTACKER") controls = next.map((node) => button(`route → ${node}${blocked.includes(node) ? " [BLOCKED]" : ""}`, "game-command", `data-id="${incident.id}" data-command="ROUTE" data-node="${node}"`, blocked.includes(node) ? "danger" : "")).join("");
  if (role === "DEFENDER") controls = next.filter((node) => node !== "EXIT").map((node) => button(`block ${node}`, "game-command", `data-id="${incident.id}" data-command="BLOCK" data-node="${node}"`, "danger")).join("") || "<span class='muted'>Пакет вышел на финишный участок.</span>";
  return `<div class="terminal-game"><div class="terminal-head">PROTOCOL MARBLES · ${secondsLeft(incident)}s · BLOCKS ${game.blockHits || 0}/3</div><div class="routes">${graph}</div><p class="event">&gt; ${esc(game.lastEvent || "READY")}</p><div class="actions">${controls}</div></div>`;
}
function trafficGame(incident, role) {
  const game = incident.minigame_state || {}; const packets = [...(game.packets || [])].sort((a, b) => a.channel - b.channel || a.sequence - b.sequence);
  const rows = packets.filter((packet) => !packet.captured).map((packet) => `<div class="traffic-packet"><span>CH-${packet.channel}</span><code>${esc(packet.id)}</code><b>SEQ ${packet.sequence}</b><i>SIG ${esc(packet.signature)}</i></div>`).join("");
  let controls = "";
  if (role === "ATTACKER") controls = packets.filter((packet) => !packet.captured).map((packet) => button(`capture ${packet.id}`, "game-command", `data-id="${incident.id}" data-command="CAPTURE" data-packet-id="${packet.id}"`)).join("");
  if (role === "DEFENDER") controls = `${button("inject_decoy", "game-command", `data-id="${incident.id}" data-command="INJECT_DECOY"`, "danger")}${button("reroute", "game-command", `data-id="${incident.id}" data-command="REROUTE"`)}`;
  return `<div class="terminal-game"><div class="terminal-head">TRAFFIC INTERCEPT · ${secondsLeft(incident)}s · SYNC ${esc(game.syncCode)} · NEXT ${game.nextSequence}/${game.required} · ALERTS ${game.alerts || 0}/3</div><p class="game-help">Собирайте пакеты по SEQ. Подпись SIG должна совпадать с SYNC.</p><div class="traffic-grid">${rows}</div><p class="event">&gt; ${esc(game.lastEvent || "READY")}</p><div class="actions">${controls}</div></div>`;
}
function firewallGame(incident, role) {
  const game = incident.minigame_state || {}; const edges = game.edges || [];
  const rules = edges.map((edge) => `<div class="firewall-rule ${edge.blocked ? "blocked" : ""} ${edge.required ? "required" : ""}"><code>${esc(edge.id)} · ${esc(edge.service)}</code><span>${esc(edge.from)} → ${esc(edge.to)}</span><b>${edge.required ? "REQUIRED" : edge.blocked ? "DENY" : "ALLOW"}</b></div>`).join("");
  let controls = "";
  if (role === "ATTACKER") controls = edges.filter((edge) => edge.from === game.position).map((edge) => button(`connect ${edge.id}`, "game-command", `data-id="${incident.id}" data-command="CONNECT" data-edge-id="${edge.id}"`, edge.blocked ? "danger" : "")).join("") || "<span class='muted'>Из этой зоны нет доступных соединений.</span>";
  if (role === "DEFENDER") controls = edges.filter((edge) => !edge.required).map((edge) => button(`${edge.blocked ? "allow" : "deny"} ${edge.id}`, "game-command", `data-id="${incident.id}" data-command="${edge.blocked ? "ALLOW" : "DENY"}" data-edge-id="${edge.id}"`, edge.blocked ? "" : "danger")).join("");
  return `<div class="terminal-game"><div class="terminal-head">FIREWALL RULES · ${secondsLeft(incident)}s · ZONE ${esc(game.position)} · DENIED ${game.deniedHits || 0}/3 · SLA ${game.outages || 0}/2</div><p class="game-help">Защитник блокирует опасные связи, сохраняя потоки REQUIRED. Две ошибки SLA открывают цель.</p><div class="firewall-grid">${rules}</div><p class="event">&gt; ${esc(game.lastEvent || "READY")}</p><div class="actions">${controls}</div></div>`;
}
function scenarioGame(incident, role) {
  const game = incident.minigame_state || {}; const objectives = game.objectives || [];
  const board = objectives.map((item) => `<div class="scenario-step ${item.completed ? "completed" : ""} ${item.fortified ? "fortified" : ""} ${item.order === game.nextStep ? "current" : ""}"><span>${item.order + 1}</span><div><b>${esc(item.label)}</b><small>${item.completed ? "ЗАВЕРШЕНО" : item.fortified ? "КОНТРМЕРА" : item.order === game.nextStep ? "ТЕКУЩИЙ ЭТАП" : "ОЖИДАНИЕ"}</small></div></div>`).join("");
  let controls = "";
  if (role === "ATTACKER") controls = objectives.filter((item) => !item.completed).map((item) => button(`${game.attackLabel || "Выполнить"}: ${item.id}`, "game-command", `data-id="${incident.id}" data-command="${game.attackCommand}" data-item-id="${item.id}"`, item.fortified ? "danger" : "")).join("");
  if (role === "DEFENDER") controls = objectives.filter((item) => item.order === game.nextStep || (item.completed && item.order === game.nextStep - 1)).map((item) => button(`${game.defenseLabel || "Контрмера"}: ${item.id}`, "game-command", `data-id="${incident.id}" data-command="${game.defenseCommand}" data-item-id="${item.id}"`, "danger")).join("") || "<span class='muted'>Доступных контрмер сейчас нет.</span>";
  return `<div class="terminal-game scenario-game"><div class="terminal-head">${esc(game.modeTitle || incident.minigame_type)} · ${secondsLeft(incident)}s · RULES ${esc(game.rulesVersion || "1.0")} · SEQ ${game.serverSequence || 0}</div><p class="game-help">${esc(game.help || "Выполните этапы сценария по порядку.")}</p><div class="scenario-score"><span>ATTACK ${game.attackScore || 0}/${game.required || objectives.length}</span><span>DEFENSE ${game.defenseScore || 0}/${Math.max(4, (game.required || 2) * 2)}</span><span>ERRORS ${game.mistakes || 0}/3</span></div><div class="scenario-board">${board}</div><p class="event">&gt; ${esc(game.lastEvent || "READY")}</p><div class="actions">${controls}</div></div>`;
}
function minigame(incident, role) {
  if (incident.minigame_type === "MEMORY_PATCH") return memoryGame(incident, role);
  if (incident.minigame_type === "PACKET_ROUTE") return packetGame(incident, role);
  if (incident.minigame_type === "TRAFFIC_INTERCEPT") return trafficGame(incident, role);
  if (incident.minigame_type === "FIREWALL_RULES") return firewallGame(incident, role);
  return scenarioGame(incident, role);
}
function incidentCard(incident) {
  const corporation = state.corporation; const attacker = incident.attacker_id === state.player.id; const ownDefense = incident.defender_id === state.player.id; const defenderCorp = corporation && incident.defender_corporation_id === corporation.id; const role = attacker ? "ATTACKER" : ownDefense ? "DEFENDER" : "OBSERVER";
  const claimAvailable = defenderCorp && !incident.defender_id && (incident.state === "DEFENDER_ALERTED" || (incident.state === "MINIGAME" && incident.minigame_state?.aiDefense));
  const claim = claimAvailable ? button(incident.minigame_state?.aiDefense ? "Перехватить управление у AI" : "Принять защиту", "claim", `data-id="${incident.id}"`) : "";
  const abort = attacker ? button("Прервать атаку", "abort-attack", `data-id="${incident.id}"`, "abort-attack") : "";
  const game = incident.state === "MINIGAME" && role !== "OBSERVER" ? minigame(incident, role) : "";
  const scripts=(state.items||[]).filter((item)=>item.item_kind==="SCRIPT"&&item.status==="EQUIPPED"&&item.charges>0&&item.metadata?.role===role).map((item)=>button(`${item.metadata.name} · ${item.charges}`,"use-script",`data-id="${incident.id}" data-item-id="${item.id}"`,"ghost small")).join("");
  const assignment=(state.corporateAssignments||[]).find((item)=>item.incident_id===incident.id);const team=assignment?`<div class="game-waiting"><b>Командная подзадача: ${esc(minigameLabel(assignment.subgame_type))}</b><span>Личный вклад ${assignment.contribution}% · роль ${esc(assignment.role)}</span>${button("Внести вклад","corporate-contribution",`data-id="${incident.id}"`)}</div>`:"";
  const waiting = incident.state === "DEFENDER_ALERTED" ? `<div class="game-waiting"><b>Ожидание защитника</b><span>Автоматическая защита включится через ${secondsLeft(incident) ?? 10} сек.</span></div>` : incident.minigame_state?.aiDefense && role === "OBSERVER" ? `<div class="game-waiting"><b>Работает AI-защита</b><span>Участник атакованной корпорации может принять управление.</span></div>` : "";
  return `<div class="item incident" data-incident-id="${incident.id}"><div class="row"><b>${esc(incident.target_name)}</b><span class="tag">${esc(incidentStateLabel(incident.state))}</span></div><small>${attacker ? "Роль: атакующий" : defenderCorp ? "Атака на вашу корпорацию" : "Наблюдение"} · ${esc(minigameLabel(incident.minigame_type))}</small>${missionPanel(incident)}${waiting}${team}<div class="bar"><span style="width:${incident.attack_progress}%"></span></div><div class="bar def"><span style="width:${incident.defense_progress}%"></span></div><div class="actions">${claim}${abort}${scripts}</div>${game}</div>`;
}

function mapNodeKind(node, corporation) {
  if (node.owner_type === "SYSTEM") return "system";
  return corporation && node.corporation_id === corporation.id ? "own" : "hostile";
}

function mapGuide() {
  return `<details class="map-help"><summary>Как это работает</summary><p>Выберите сервер, изучите сложность и награду, затем начните атаку. Успешный взлом шлюза откроет внутреннюю сеть. Свою инфраструктуру можно улучшать.</p></details><div class="map-key"><h4>Обозначения</h4><span><i class="legend-own"></i>Ваша корпорация</span><span><i class="legend-system"></i>Системные серверы</span><span><i class="legend-hostile"></i>Другие корпорации</span><span><i class="legend-gateway"></i>Пограничный шлюз</span></div>`;
}
document.addEventListener("click", (event) => {
  const operation=event.target.closest('[data-map-incident]');
  if(operation){focusIncident(operation.dataset.mapIncident);return;}
  const control = event.target.closest("[data-map-control]");
  if (!control) return;
  if(control.dataset.mapControl==='fullscreen'){const full=document.querySelector('.topology-card').classList.toggle('graph-fullscreen');control.textContent=full?'Свернуть карту':'На весь экран';requestAnimationFrame(fitGraph);return;}
  if (control.dataset.mapControl === "close") { mapSelected=null; renderMap(); return; }
  const scroll = document.querySelector("#nodes .map-scroll");
  const canvas = scroll?.querySelector(".map-canvas");
  if (!canvas) return;
  if (control.dataset.mapControl === "back") {
    document.querySelector('.topology-card')?.classList.remove('graph-fullscreen');
    document.querySelector("#refresh")?.focus();
    document.querySelector(".operations-card")?.scrollIntoView({ block: "start" });
    return;
  }
  if(control.dataset.mapControl==='fit'){fitGraph();return;}
  mapOverview=false;applyGraphZoom(mapZoom*(control.dataset.mapControl==='in'?1.2:1/1.2));
});

function targetKey() {
  return 'map-target/'+state.player.id+'/'+state.corporation?.id;
}
function selectedServer(gateway) {
  const selected=sessionStorage.getItem(targetKey());
  return state.nodes.find(n=>n.id===selected && n.map_internal && n.map_gateway_id===gateway && n.corporation_id!==state.corporation?.id);
}
function segmentLink(id,target=selectedServer(id)?.id) {
  const href='/segment.html?gateway='+encodeURIComponent(id)+(target?'#node-'+encodeURIComponent(target):'');
  return `<a class="segment-link" href="${esc(href)}">${target?'Открыть выбранный сервер':'Открыть внутреннюю сеть'}</a>`;
}

function activeSegmentGateway() {
  const session=state.wave?.training?.segment;
  if(!session) return null;
  return state.nodes.find(n=>n.is_gateway && (session.gateway ? n.id===session.gateway : n.corporation_id===session.corporation))?.id;
}

function gatewayRaidControls(node, t) {
  const selected=selectedServer(node.id);
  return (selected?`<p>Выбранный сервер: <b>${esc(selected.name)}</b> ${button('Снять выбор','clear-raid-server')}</p>`:'')+gatewayActions(node,t);
}
function gatewayActions(node, t) {
  if (!state.wave.online || !t.netrunner) return "";
  const control=(label,action,attrs="")=>button(label,"wave-training",`data-command="${action}" data-version="${t.version}" ${attrs}`);
  const disconnect=t.canDisconnect && (activeSegmentGateway()===node.id || (!t.segment && t.target===node.corporation_id))
    ? control("Отключиться","disconnect") : "";
  const fleet=t.backdoors;
  const link=fleet?.links.find(l=>l.gateway===node.id);
  if(link && ["unknown","known"].includes(t.phase)) {
    if(link.active && t.canAct) return control("Войти через игровой бэкдор","enter-backdoor",`data-gateway="${node.id}"`);
    if(!link.active) return "Игровой бэкдор приостановлен. Слот поддержки занят. "+control("Взломать шлюз","scan-gateway",`data-gateway="${node.id}"`);
  }
  if(t.target===node.corporation_id && t.phase==="installing") return "Идёт установка игрового бэкдора. "+disconnect;
  if(!link && activeSegmentGateway()===node.id && ["access","decoded"].includes(t.phase) && t.canAct)
    return (fleet?.supports||[]).filter(s=>s.on && s.used<s.slots).map(s=>control("Установить игровой бэкдор · поддержка "+s.id.slice(0,8)+" · 1 действие","install-backdoor",`data-gateway="${node.id}" data-support="${s.id}"`)).join("")+disconnect;
  if (t.target===node.corporation_id) {
    if (t.phase==="scanning") return "Идёт разведка выбранного шлюза. "+disconnect;
    if (t.phase==="known" && t.canAct) return control("Открыть мини-игру · 2 действия","play");
    if (t.phase==="playing") return t.canAct
      ? `<p>Пакет в ${esc(t.position)}. Доведите его до EXIT. Заблокировано: ${esc(t.blocked?.join(", ")||"—")}</p>`+
        t.choices.map(node=>control(node,"move",`data-node="${esc(node)}"`)).join("")+disconnect
      : "Мини-игру проходит другой участник.";
    if (activeSegmentGateway()===node.id) return disconnect;
  }
  return t.canAct && ["unknown","known","access","decoded"].includes(t.phase)
    ? control("Взломать шлюз","scan-gateway",`data-gateway="${node.id}"`) : "";
}

function mapInspector(node, corporation) {
  if (state.wave && node.map_internal) {
    const own=node.corporation_id===corporation?.id;
    const gateway=node.map_gateway_id;
    const parent=state.nodes.find(n=>n.id===node.parent_node_id);
    const open=gateway && (own || activeSegmentGateway()===gateway);
    const choose=!own && gateway && state.wave.training?.netrunner
      ? button('Выбрать сервер','choose-raid-server',`data-id="${esc(node.id)}"`) : '';
    return `<aside class="map-inspector"><h3>${esc(node.name)}</h3><p>${esc(node.corporation_name||'Системная сеть')}</p>
      ${parent?`<p>Подключён к узлу «${esc(parent.name)}»</p>`:''}
      ${choose}${open?segmentLink(gateway,node.id):!own?'<p>Для действий внутри сети откройте сеанс через её шлюз.</p>':''}</aside>`;
  }
  const own = corporation && node.corporation_id === corporation.id; const manager = mayManageNode(node, corporation); const loot = node.loot || {};
  const playableGateway=state.wave?.training && node.is_gateway && node.owner_type==="PLAYER" && !own;
  const actions = playableGateway ? gatewayRaidControls(node,state.wave.training) : targetState(node, corporation) === "attackable" ? button(node.is_gateway ? "Взломать шлюз" : "Начать атаку", "attack", `data-id="${node.id}"`) : manager && !node.is_gateway && node.status==="AVAILABLE" ? ["firewall","intrusion_detection","encryption","compute","recovery"].map((type)=>button(`${type} ${Number(node.upgrades?.[type]||0)}→${Number(node.upgrades?.[type]||0)+1}`,"upgrade-node",`data-id="${node.id}" data-upgrade-type="${type}"`,"small")).join("")+button("Архивировать","archive-node",`data-id="${node.id}"`,"danger small") : manager&&node.status==="ARCHIVED"?button("Продать сервер","sell-node",`data-id="${node.id}"`,"danger"):"";
  const segment = state.wave ? (node.is_gateway && (own || activeSegmentGateway()===node.id) ? segmentLink(node.id) : "")
    : node.is_gateway && node.has_hidden_segment ? `<div class="segment-status ${node.segment_unlocked ? "open" : "locked"}"><b>${node.segment_unlocked ? "Сегмент открыт" : "Внутренняя сеть скрыта"}</b><span>${node.segment_unlocked ? "Узлы добавлены на карту вашей корпорации" : "Успешная атака откроет скрытые серверы"}</span></div>` : "";
  const base = hackPayout(playableGateway?2:node.difficulty);
  const members = corporation?.members || [];
  const managed = members.length > 1 && members.some(m => m.role === "OWNER" || (playableGateway && m.role === "DEPUTY"));
  const mine = members.find(m => m.id === state.player.id);
  const payout = playableGateway && members.length===1 ? splitHackCredits(base,100) :
    managed ? splitHackCredits(base,mine?.hack_credit_pct ?? 0) : base;
  return `<aside class="map-inspector"><div class="graph-target-title"><p class="map-node-role">${node.is_gateway ? "Пограничный шлюз" : "Сервер"}</p><h3>${esc(node.name)}</h3></div><div class="graph-target-facts"><span>Сложность<b>${node.difficulty} / 5</b></span>${node.corporation_id !== corporation?.id || node.owner_type === "SYSTEM" ? `<span>Первая победа<b>${payout.personalCredits} лично · ${payout.credits} в казну</b></span>` : ""}</div><div class="graph-target-details"><p>${node.owner_type === "SYSTEM" ? esc(node.corporation_name || "Системная цель") : esc(node.corporation_name || "Корпорация")}</p><dl><dt>Тип</dt><dd>${esc(node.server_type)}</dd><dt>Сложность</dt><dd>${node.difficulty} / 5 · ${node.difficulty_rating||node.difficulty*20}/100</dd><dt>Статус</dt><dd>${node.discovered ? "Обнаружен" : "Видим"}</dd></dl>${loot.description ? `<p class="map-loot">${esc(loot.description)}</p>` : ""}${segment}</div><div class="actions">${actions}</div>${mapGuide()}<button class="ghost graph-close" data-map-control="close" aria-label="Закрыть сведения о сервере">Закрыть</button></aside>`;
}

function serverMap(nodes, corporation) {
  const active=state.incidents.filter(i=>!i.finished_at);
  const training=state.wave?.training;
  const scan=training?.netrunner && training.canAct && state.wave.online && ["unknown","known","access","decoded"].includes(training.phase)
    ? button("Разведать шлюз · 1 действие, 2 внешних данных", "wave-training", `data-command="discover" data-version="${training.version}"`)
    : training?.phase==="scanning" ? '<span role="status">Идёт разведка шлюза</span>' : "";
  const alerts=active.map(i=>`<button class="ghost ${i.attacker_id===state.player.id?'':'graph-defense'}" data-map-incident="${esc(i.id)}">${i.attacker_id===state.player.id?'Атака':'Защита'} · ${esc(i.target_name)}</button>`).join('');
  const cancel=training?.canCancel?button("Отменить действие","wave-training",`data-command="cancel-action" data-version="${training.version}"`):"";
  return `<div class="graph-operation-strip"><h2>Операции</h2>${scan}${cancel}${alerts||(!scan&&!cancel?'<span>Активных операций нет — выберите цель на карте</span>':'')}</div>` + graphMarkup({nodes, corporation, query:mapQuery, kind:mapKind, selectedId:mapSelected, zoom:mapZoom, esc, inspector:mapInspector});
}

function renderMap(focusSearch = false) {
  if (!state) return; const previous = $("#nodes .map-scroll"); const left = previous?.scrollLeft; const top = previous?.scrollTop;
  const oldFilter=previous?.dataset.filter, filter=JSON.stringify([mapQuery,mapKind]);
  const focused=document.activeElement, focusId=focused?.id, cursorStart=focused?.selectionStart, cursorEnd=focused?.selectionEnd;
  const detailsOpen=document.querySelector('.graph-target-details')?.open;
  const signature = JSON.stringify([state.nodes,state.wave?.training?.version,state.wave?.training?.netrunner,state.wave?.training?.canAct,state.wave?.online,state.corporation?.id,state.corporation?.role,state.corporation?.members?.map(m=>[m.role,m.payroll_version]),mapQuery,mapKind,mapSelected,state.nodes.map(n=>targetState(n,state.corporation)),state.incidents.filter(i=>!i.finished_at).map(i=>[i.id,i.state])]);
  if (previous && signature === mapSignature) return;
  mapSignature = signature;
  $("#nodes").innerHTML = serverMap(state.nodes, state.corporation);
  if(detailsOpen && document.querySelector('.graph-target-details')) document.querySelector('.graph-target-details').open=true;
  syncPendingActions();
  requestAnimationFrame(() => {
    const scroll = $("#nodes .map-scroll"); if (scroll) { scroll.scrollLeft = left ?? 0; scroll.scrollTop = top ?? 0; }
    if(scroll) scroll.dataset.filter=filter;
    applyGraphZoom(mapZoom);
    if (!previous) fitGraph();
    else if (oldFilter!==filter) {
      mapOverview=false;applyGraphZoom(1);
      const first = document.querySelector('.map-node-button');
      if (first && scroll) { scroll.scrollLeft=Math.max(0,first.offsetLeft*mapZoom-scroll.clientWidth/2); scroll.scrollTop=Math.max(0,first.offsetTop*mapZoom-scroll.clientHeight/2); }
      centerMapSelection();
    }
    if (focusSearch || focusId==='mapSearch' || focusId==='mapKind') { const input = document.getElementById(focusSearch?'mapSearch':focusId); if(input){input.focus({preventScroll:true});if(typeof cursorStart==='number'&&input.setSelectionRange)input.setSelectionRange(cursorStart,cursorEnd);} }
  });
}

function centerMapSelection() {
  const scroll = document.querySelector("#nodes .map-scroll");
  const selected = scroll?.querySelector(".map-node-button.selected") || scroll?.querySelector(".map-node-button.attackable") || scroll?.querySelector(".map-node-button");
  if (!scroll || !selected) return;
  scroll.scrollLeft = selected.offsetLeft * mapZoom - scroll.clientWidth / 2;
  scroll.scrollTop = selected.offsetTop * mapZoom - scroll.clientHeight / 2;
}
let mapResizeFrame;
window.addEventListener("resize", () => {
  cancelAnimationFrame(mapResizeFrame);
  mapResizeFrame = requestAnimationFrame(()=>mapOverview?fitGraph():centerMapSelection());
});

function beginMapDrag(event) {
  const scroll = event.target.closest(".map-scroll");
  if (mapDrag || !scroll || event.button !== 0 || event.target.closest("button,input,select,a,label")) return;
  mapDrag = { scroll, pointerId: event.pointerId, x: event.clientX, y: event.clientY, left: scroll.scrollLeft, top: scroll.scrollTop };
  scroll.classList.add("dragging"); scroll.setPointerCapture?.(event.pointerId); event.preventDefault();
}

function moveMapDrag(event) {
  if (!mapDrag || event.pointerId !== mapDrag.pointerId) return;
  mapDrag.scroll.scrollLeft = mapDrag.left - (event.clientX - mapDrag.x);
  mapDrag.scroll.scrollTop = mapDrag.top - (event.clientY - mapDrag.y);
  event.preventDefault();
}

function endMapDrag(event) {
  if (!mapDrag || event.pointerId !== mapDrag.pointerId) return;
  mapDrag.scroll.classList.remove("dragging"); mapDrag.scroll.releasePointerCapture?.(event.pointerId); mapDrag = null;
}

function focusIncident(incidentId) {
  document.querySelector('.topology-card')?.classList.remove('graph-fullscreen');
  switchTab("game");
  requestAnimationFrame(() => document.querySelector(`[data-incident-id="${incidentId}"]`)?.scrollIntoView({ behavior: "smooth", block: "start" }));
}

function switchTab(name, focusView = false, keyboard = false) {
  activeTab = ["game", "terminal", "corporation", "profile", "lab", "instructions"].includes(name) ? name : "game"; sessionStorage.setItem("hvdTab", activeTab);
  document.querySelectorAll("[data-tab]").forEach((item) => {
    const selected=item.dataset.tab===activeTab;
    item.classList.toggle("active",selected);
    if(selected)item.setAttribute("aria-current","page");else item.removeAttribute("aria-current");
  });
  document.querySelectorAll("[data-view]").forEach((item) => { const selected = item.dataset.view === activeTab; item.classList.toggle("active", selected); item.hidden = !selected; });
  if (focusView) requestAnimationFrame(() => document.querySelector(`[data-view="${activeTab}"]`)?.scrollIntoView({ behavior: keyboard || matchMedia('(prefers-reduced-motion: reduce)').matches ? "instant" : "smooth", block: "start" }));
}

let eventRevision = 0, refreshRunning = false;
const queuedRefresh = createRefreshQueue(async () => {
  if (!token) return;
  const sessionToken = token, revision = eventRevision;
  refreshRunning = true;
  try {
    const [profile, nodeTemplates] = await Promise.all([
      api(`/me?compact=1${state?.referenceVersion ? `&reference=${encodeURIComponent(state.referenceVersion)}` : ''}`),
      state?.nodeTemplates || api("/node-templates")
    ]);
    if (token !== sessionToken) return;
    if (revision !== eventRevision) { void refresh(); return; }
    state = { ...mergeProfile(state, profile), nodeTemplates }; render();
  } catch (error) { if (token === sessionToken) { if (error.status === 401 || /сеанс|вход/i.test(error.message)) logout(); else notice(error.message, true); } }
  finally { refreshRunning = false; }
});
function refresh() { return queuedRefresh(); }
function renderOperations() {
  const active = state.incidents.filter(incident => !incident.finished_at);
  $("#incidents").innerHTML = active.length ? active.map(incidentCard).join("") : "<p class='muted'>Активных операций нет.</p>";
  syncPendingActions();
  renderMap();
}
function updateIncident(payload) {
  eventRevision++;
  if (patchIncident(state, payload)) { renderOperations(); if (refreshRunning) void refresh(); return true; }
  return false;
}
function catalogCard(item,kind){const resourceText=Object.entries(item.resources||{}).map(([code,count])=>`${code}×${count}`).join(", ")||"без материалов";return `<article class="catalog-item"><h3>${esc(item.name)}</h3><code>${esc(item.code)}</code><dl><dt>Цена</dt><dd>${Number(item.credits).toLocaleString("ru-RU")} cr</dd><dt>${kind==="implants"?"Нагрузка":"RAM / нагрев"}</dt><dd>${kind==="implants"?item.load:`${item.ram} / ${item.heat}`}</dd><dt>Ресурсы</dt><dd>${esc(resourceText)}</dd></dl><div class="actions">${button("Заявка за личные","request-item",`data-kind="${kind}" data-code="${item.code}" data-funding="PERSONAL"`)}${state.corporation?button("За счёт корпорации","request-item",`data-kind="${kind}" data-code="${item.code}" data-funding="CORPORATION"`,"ghost"):""}</div></article>`;}
function renderDevelopment(){const resources=(state.resources||[]).map((item)=>`<span>${item.owner_type==="PLAYER"?"Лично":"Компания"} · ${esc(item.resource_code)} × ${item.quantity}</span>`).join("")||"<span>Материалов пока нет</span>";const requests=(state.approvalRequests||[]).map((request)=>`<div class="item"><b>${esc(request.item_code)}</b><span class="request-status">${esc(request.status)}</span>${request.reason?`<small>${esc(request.reason)}</small>`:""}</div>`).join("")||"<p class='muted'>Заявок нет.</p>";const implants=(state.items||[]).filter((item)=>item.item_kind==="IMPLANT");const scripts=(state.items||[]).filter((item)=>item.item_kind==="SCRIPT");$("#profilePanel").innerHTML=`<div class="profile-stats"><span>Личные кредиты: <b>${formatCredits(state.player.personalCredits||0)}</b></span><span>Кибернагрузка: <b>${implants.filter((x)=>x.status==="EQUIPPED").reduce((sum,x)=>sum+Number(x.metadata?.load||0),0)} / ${state.player.cyberCapacity||10}</b></span><span>Специализация: <b>${esc(state.player.specialization||"BALANCED")}</b></span></div><h3>Ресурсы</h3><div class="resource-chips">${resources}</div><h3>Установленные и приобретённые импланты</h3><div class="stack">${implants.map((item)=>`<div class="item"><b>${esc(item.metadata?.name||item.item_code)}</b> <span class="tag">${esc(item.status)}</span><div class="actions">${item.status!=="REVOKED"?button(item.status==="EQUIPPED"?"Снять":"Установить",item.status==="EQUIPPED"?"unequip-item":"equip-item",`data-id="${item.id}"`):""}</div></div>`).join("")||"<p class='muted'>Имплантов нет.</p>"}</div><h3>Каталог имплантов</h3><div class="catalog-grid">${(state.itemCatalog?.implants||[]).map((item)=>catalogCard(item,"implants")).join("")}</div>`;$("#labPanel").innerHTML=`<div class="profile-stats"><span>Скриптов: <b>${scripts.length}</b></span><span>Активных: <b>${scripts.filter((x)=>x.status==="EQUIPPED").length}</b></span></div><h3>Колода</h3><div class="stack">${scripts.map((item)=>`<div class="item"><b>${esc(item.metadata?.name||item.item_code)}</b> <span class="tag">${esc(item.status)}</span><small>${esc(item.metadata?.role||"")} · зарядов ${item.charges??0}</small><div class="actions">${item.status!=="REVOKED"?button(item.status==="EQUIPPED"?"Убрать из колоды":"В колоду",item.status==="EQUIPPED"?"unequip-item":"equip-item",`data-id="${item.id}"`):""}</div></div>`).join("")||"<p class='muted'>Скриптов нет.</p>"}</div><h3>Безопасные рецепты</h3><div class="catalog-grid">${(state.itemCatalog?.scripts||[]).map((item)=>catalogCard(item,"scripts")).join("")}</div><h3>История заявок</h3><div class="request-list">${requests}</div>`;}
function addRechargeControls(){for(const item of (state.items||[]).filter(x=>x.item_kind==="SCRIPT"&&x.status!=="REVOKED"&&Number(x.charges)<Number(x.metadata?.charges||1))){const anchor=document.querySelector(`#labPanel button[data-id="${item.id}"]`);if(anchor)anchor.insertAdjacentHTML("afterend",button("Перезарядить · 200 cr + DATA_FRAGMENT","recharge-script",`data-id="${item.id}"`,"ghost"));}}
function addProposalControls(){const c=state.corporation;if(!c)return;const ownNodes=state.wave ? state.wave.recovery.nodes.map(n=>({id:n.id,name:n.kind+" L"+(n.upgrade?.current.level??1)})) : state.nodes.filter(n=>n.corporation_id===c.id&&!n.is_gateway&&n.status==="AVAILABLE"),manager=["OWNER","OFFICER"].includes(c.role),rows=(c.proposals||[]).map(p=>`<div class="item"><b>${esc(p.proposal_type)}${p.target_node_name?` · ${esc(p.target_node_name)}`:""}</b><span class="request-status">${esc(p.status)}</span><small>${esc(p.display_name)}${p.payload?.upgradeType?` · ${esc(p.payload.upgradeType)}`:""}</small>${p.status==="PENDING"?`<div class="actions">${manager?button("Согласовать","approve-proposal",`data-id="${p.id}"`)+button("Отклонить","reject-proposal",`data-id="${p.id}"`,"danger"):p.proposed_by_player_id===state.player.id?button("Отменить","cancel-proposal",`data-id="${p.id}"`,"ghost"):""}</div>`:""}</div>`).join("");$("#corporation").insertAdjacentHTML("beforeend",`<h3>Предложения участников</h3><div class="forms"><select id="proposalType"><option value="CORPORATION_UPGRADE">Улучшить корпорацию</option><option value="SERVER_UPGRADE">Улучшить сервер</option></select><select id="proposalNode">${ownNodes.map(n=>`<option value="${n.id}">${esc(n.name)}</option>`).join("")}</select><select id="proposalUpgrade"><option>firewall</option><option>intrusion_detection</option><option>encryption</option><option>compute</option><option>recovery</option></select><button data-action="create-proposal">Отправить предложение</button></div><div class="stack">${rows||"<p class='muted'>Предложений нет.</p>"}</div>`);}
window.addEventListener('storage',event=>{
  if(state?.wave && event.storageArea===localStorage &&
     event.key?.startsWith('auction-bid:'+state.player.id+':'+state.wave.corporationId+':')) render();
});

function fundingKey(node) {
  return 'storage-funding:'+state.player.id+':'+state.wave.corporationId+':'+node;
}

function storageUpgradeMarkup(upgrade,node,canFund,kind='storage') {
  if(!upgrade) return "";
  const {current,next,credits,data}=upgrade;
  const paidCredits=upgrade.paidCredits??0,paidData=upgrade.paidData??0;
  const pending=node&&sessionStorage.getItem(fundingKey(node));
  const controls=pending||canFund
    ? button(pending?'Проверить отправленный взнос':'Внести в улучшение','wave-fund',`data-id="${node}"`):'';
  const paused=state.wave.auction?.state==='open'&&upgrade.paidCredits!==undefined;
  const name={storage:'хранилища',gpu:'GPU',support:'поддержки'}[kind];
  const unit={storage:'Ёмкость',gpu:'Мощность GPU',support:'Слоты поддержки'}[kind];
  const production=kind==='storage'?`Выпуск при накоплении — ${current.production} → ${next.production} данных за игровой час<br>`:'';
  return `<div ${kind==='storage'?'data-storage-upgrade':'data-equipment-upgrade'} data-node="${node}"><b>Улучшение ${name} L${current.level} → L${next.level}</b>
    <p>Разовая цена — ${formatCredits(credits)} кр. и ${data} корпоративных данных</p>
    <p>${unit} — ${current.capacity} → ${next.capacity}${kind==='storage'?' данных':''}<br>
    ${production}
    Содержание — ${current.upkeep} → ${next.upkeep} кр. за игровой час работы</p>
    <p>Внесено ${paidCredits} кр. и ${paidData} данных. Осталось ${credits-paidCredits} кр. и ${data-paidData} данных.</p>${paused?'<p>Взносы приостановлены до закрытия лота.</p>':''}${controls}</div>`;
}

function storageForecastMarkup(forecast) {
  if(!forecast) return "";
  const {now,until,fullAt,disconnectAt,reason,offline}=forecast;
  const interval=at=>{
    const minutes=Math.max(0,Math.ceil((at-now)/60000));
    const hours=Math.floor(minutes/60), rest=minutes%60;
    return [hours&&hours+" ч",rest&&rest+" мин"].filter(Boolean).join(" ")||"0 мин";
  };
  const status={storage_absent:"У компании нет хранилища.",auction:"Хранилище выставлено на торги.",
    debt:"Хранилище отключено из-за долга.",stopped:"Хранилище остановлено."};
  const fill=fullAt===now?"Свободные места уже закончились.":fullAt!==null?
    "Свободные места закончатся через "+interval(fullAt)+".":offline?"":disconnectAt!==null?
    "Производство остановится до заполнения.":"Свободных мест хватит на ближайшие "+interval(until)+".";
  const power=offline?status[offline]:disconnectAt!==null?
    "Отключение через "+interval(disconnectAt)+(reason==="lot_debt"?" из-за долга по лоту.":" из-за неоплаты содержания."):
    "Отключение в ближайшие "+interval(until)+" не ожидается.";
  return `<p data-storage-forecast><b>Прогноз в игровом времени</b><br>${[fill,power].filter(Boolean).join(" ")}</p>`;
}

function render() {
  const history=document.querySelector("#transferHistory");
  if(history && history.dataset.company!==state.wave?.corporationId) history.close();
  const drafts = snapshotDrafts(document, dirtyControls);
  const corporation = state.corporation; $("#login").hidden = true; $("#app").hidden = false; $("#connection").textContent = "В сети"; $("#playerName").textContent = state.player.displayName; $("#credits").textContent = corporation ? formatCredits(corporation.credits) : "—"; $("#corpSummary").textContent = corporation ? `${corporation.name} · роль ${state.wave?.training?.actingDirector?'И. о. директора':corporation.role==='DEPUTY'?'Заместитель директора':corporation.role} · уровень ${corporation.level}` : "Вне корпорации";
  $("#sessionWatermark").textContent = `${state.player.displayName} · ${String(state.player.id).slice(0, 8)} · CYBER RANGE`;
  if (!corporation) $("#corporation").innerHTML = `<div class="forms"><p class="muted">Создайте корпорацию или примите приглашение.</p><input id="corpName" placeholder="Название корпорации"><button data-action="create-corp">Создать</button>${state.invitations.map((invite) => `<div class="item"><b>${esc(invite.corporation_name)}</b><div class="actions">${button("Принять", "accept-invite", `data-id="${invite.id}"`)}${button("Отклонить","decline-invite",`data-id="${invite.id}"`,"ghost")}</div></div>`).join("")}</div>`;
  else { const serverCount = state.wave ? state.wave.recovery.nodes.length+1 : state.nodes.filter((node) => node.corporation_id === corporation.id).length;const leadership=corporation.role==="OWNER";const manager=state.wave?.training?.actingDirector || ["OWNER","DEPUTY","OFFICER"].includes(corporation.role);const members=corporation.members.map((member)=>{const controls=memberActions(corporation,member);return `<div class="item"><span>${member.online?"●":"○"} ${esc(member.display_name)}</span> <span class="tag">${member.role === 'OWNER' ? 'Директор' : member.id===state.player.id && state.wave?.training?.actingDirector ? 'И. о. директора' : member.role==='DEPUTY'?'Заместитель директора':member.role}</span>${member.accountant ? '<span class="tag">Бухгалтер</span>' : ''}${controls}${payrollControls(corporation, member)}</div>`}).join("");const templateOptions=(state.nodeTemplates||[]).map((template)=>`<option value="${template.code}">${esc(template.name)} · ${Number(template.price).toLocaleString("ru-RU")} cr</option>`).join("");const approvals=(corporation.approvalRequests||[]).map((request)=>`<div class="item"><b>${esc(request.display_name)} · ${esc(request.item_code)}</b><div class="actions">${button("Согласовать","corp-approve-request",`data-id="${request.id}"`)}${button("Отклонить","corp-reject-request",`data-id="${request.id}"`,"danger")}</div></div>`).join("");const ledger=(corporation.transactions||[]).slice(0,20).map((entry)=>`<div class="history"><b>${esc(entry.type)}</b><span>${entry.amount>0?"+":""}${entry.amount} · баланс ${entry.balance_after}</span></div>`).join("");$("#corporation").innerHTML = `<div class="corporation-summary"><div><b>${corporation.level}</b><span>уровень</span></div><div><b>${formatCredits(corporation.credits)}</b><span>кредитов</span></div><div><b>${corporation.members.length}/${corporation.memberLimit}</b><span>участников</span></div><div><b>${serverCount}/${corporation.serverSlotLimit}</b><span>серверов</span></div></div><h3>Участники</h3><div class="stack">${members}</div><h3>Управление</h3><div class="forms">${manager?`<input id="inviteName" placeholder="Логин или имя игрока"><button data-action="invite">Пригласить</button><input id="nodeName" placeholder="Название нового сервера"><select id="nodeTemplate">${templateOptions}</select><button data-action="buy-node">Купить сервер</button>`:""}${leadership?button("Улучшить корпорацию", "upgrade-corp"):""}${(!leadership||state.wave)?button("Выйти из корпорации","leave-corp","","danger"):""}</div>${approvals?`<h3>Согласование расходов</h3><div class="stack">${approvals}</div>`:""}<h3>Журнал экономики</h3><div class="economy-log">${ledger||"<p class='muted'>Операций нет.</p>"}</div>`; }
  if (state.wave) {
    const stock=state.wave;
    const mode=stock.mode==="auto" ? (stock.autoSell?"Авто · монетизация":"Авто · накопление") : stock.mode === "monetize" ? "Монетизация" : "Накопление";
    const canManage=stock.training?.canSpend;
    const unresolved=bidOutbox(localStorage,state.player.id,stock.corporationId).pending();
    $("#corporation").insertAdjacentHTML("afterbegin", `<div class="item"><b>Хранилище${stock.recovery?.storageUpgrade?" L"+stock.recovery.storageUpgrade.current.level:""}</b><p>Занято: ${stock.occupied}/${stock.recovery?.storageUpgrade?.current.capacity??0} · Резерв: ${stock.reserved} · Данные компании: ${stock.storedData} · Буфер шлюза: ${stock.externalData}/120 · ${mode}</p>${storageForecastMarkup(stock.recovery?.storageForecast)}${storageUpgradeMarkup(stock.recovery?.storageUpgrade,stock.recovery?.nodes.find(n=>n.primary)?.id,canManage&&stock.online&&!stock.debt)}${canManage ? (button(stock.mode==="monetize" ? "Включить накопление" : "Включить монетизацию","wave-mode") + (stock.mode!=="auto"?button("Авторежим · 1 действие","wave-auto"):"") + button(`Купить поддержку L1 · ${stock.supportPurchase.price} кр., ${stock.supportPurchase.data} данных`,"wave-support")) : ""}</div>`);
    const forecast=stock.recovery;
    if(stock.sales) {
      const {offers,nodes,canManage,now}=stock.sales;
      const proposed=new Set(offers.filter(o=>o.seller_corporation_id===stock.corporationId).map(o=>o.node_id));
      const cards=offers.map(o=>{
        const own=o.seller_corporation_id===stock.corporationId;
        const revoke=canManage?button(own?'Отозвать предложение':'Проверить и купить',own?'wave-sale-withdraw':'wave-sale-accept',`data-id="${esc(o.id)}"`):'';
        return `<div class="item"><b>${own?'Исходящее':'Входящее'} предложение · ${esc(o.node_name)}</b><p>${esc(o.seller)} → ${esc(o.buyer)} · ${esc(o.price)} кр. · ${o.stored_units} ед. данных при выставлении · осталось ${Math.ceil((Number(o.expires_ms)-now)/60000)} игровых мин.</p>${revoke}</div>`;
      });
      for(const r of stock.sales.receipts??[]) cards.push(`<div class="item" data-sale-receipt="${esc(r.proposalId)}"><b>Покупка · ${esc(r.name)}</b><p>Квитанция ${esc(r.requestId)} · ${esc(r.price)} кр. · ${r.units} ед. данных · принятый долг ${esc(r.debt)} кр.</p></div>`);
      for(const n of nodes.filter(n=>!proposed.has(n.node))) {
        cards.push(`<div class="item"><b>${esc(n.name)}</b><p>Цена продажи: ${esc(n.price)} кр. · с узлом перейдёт ${n.units} ед. данных</p>${button('Предложить продажу','wave-sale-create',`data-id="${esc(n.node)}"`)}</div>`);
      }
      if(cards.length) $("#corporation").insertAdjacentHTML("beforeend",`<h3>Продажа узлов</h3>${cards.join('')}`);
    }
    if(forecast) {
      if(canManage && forecast.replacement) {
        const r=forecast.replacement;
        $("#corporation").insertAdjacentHTML("afterbegin",`<div class="item"><b>Основное хранилище продано</b><p>Новый склад начнёт с пустым запасом. Буфер шлюза сохранится.</p>${button('Купить хранилище L1 · '+r.price+' кр.','wave-replacement',`data-id="${esc(r.sale)}"`)}</div>`);
      }
      const remaining=at=>Math.max(0,Math.ceil((at-forecast.now)/60000));
      const names={gpu:'GPU',storage:'Хранилище',support:'Поддержка'};
      const problem=forecast.nodes.find(n=>n.id===forecast.problem?.node);
      const forecastText=forecast.reason?esc(forecast.reason):
        `Первая выручка через ${remaining(forecast.saleAt)} игровых мин. Запас до неё: ${forecast.required} кр. Не хватает: ${esc(forecast.missing)} кр.`;
      const startButtons=canManage?forecast.nodes.filter(n=>!n.on).map(n=>
        button('Включить '+names[n.kind]+' · 1 действие'+(n.withSupport?.required!=null?' · запас с поддержкой '+n.withSupport.required+' кр.':''),'wave-start',`data-id="${esc(n.id)}"`)).join(''):'';
      const auction=stock.auction;
      const owner=corporation?.role==='OWNER'||stock.training?.actingDirector;
      const decisions=owner&&auction?.caseId&&auction.state!=='open'
        ? button('Выставить на торги','wave-publish')+(auction.state==='awaiting'?button('Восстановить · 48 часов','wave-restore'):'')+
          (auction.state==='blocked'?button('Погасить минимум и выставить','wave-minimum'):''):'';
      const notices={awaiting:'Ожидается решение владельца',recovering:'Идёт срок погашения долга',open:'Имущество выставлено на торги',
        blocked:'Долг блокирует торги. Шлюз погашает долг.',minimum:'Шлюз погашает минимум для открытия торгов',unsold:'Лот закрыт без продажи. Серверы остаются у компании.'};
      if(auction?.caseId) $("#corporation").insertAdjacentHTML("afterbegin",`<div class="item"><b>Дело о банкротстве</b><p>${esc(notices[auction.state]||'')}${auction.due?' · до окончания '+remaining(Number(auction.due))+' игровых мин.':''}</p>${decisions}</div>`);
      if(auction?.lots.length) {
        const cards=auction.lots.map(l=>{
          const minimum=l.leader?BigInt(l.price)+1n:BigInt(l.min_bid);
          const offer=canManage&&!unresolved.some(p=>p.lotId===l.id)&&l.corporation_id!==stock.corporationId&&minimum<=BigInt(l.max_bid)
            ?button('Сделать ставку от '+minimum+' кр.','wave-bid',`data-id="${l.id}"`):'';
          return `<div data-auction-lot="${l.id}"><b>${esc(l.name)}</b><p>${l.assets.map(n=>esc(n.name)+(n.project?' (внесено '+n.project.paidCredits+' кр. и '+n.project.paidData+' данных, осталось '+(n.project.credits-n.project.paidCredits)+' кр. и '+(n.project.data-n.project.paidData)+' данных)':'')).join(', ')} · ${l.assets.reduce((sum,n)=>sum+n.stored,0)} данных · долг ${esc(l.assumed_debt)} кр.
            · потолок ${esc(l.max_bid)} кр. · до закрытия ${remaining(Number(l.closes_ms))} игровых мин.</p>
            <p>${l.leader?'Лидер: '+esc(l.leader_name)+' · '+esc(l.price)+' кр.':'Ставок пока нет'}</p>${offer}</div>`;
        });
        $("#corporation").insertAdjacentHTML("afterbegin",`<div class="item"><b>Торги</b>${cards.join('')}</div>`);
      }
      if(auction?.deals?.length) {
        const states={pending:'к оплате',paid:'оплачен',overdue:'просрочен',transferred:'передан с имуществом'};
        const deals=auction.deals.map(d=>`<p>${d.leader===stock.corporationId?'Покупка':'Продажа'} · ${d.assets.map(n=>esc(n.name)).join(', ')}
          · ${esc(d.price)} кр. · долг покупателя ${esc(d.assumed_debt)} кр., ${states[d.debt_status]}
          ${d.debt_status==='pending'?'через '+remaining(Number(d.debt_due))+' игровых мин.':''}</p>`);
        $("#corporation").insertAdjacentHTML("afterbegin",`<div class="item"><b>Завершённые торги</b>${deals.join('')}</div>`);
      }
      if(auction?.kit && owner) {
        const plan=auction.kitSaving;
        const free=BigInt(stock.credits)-BigInt(stock.reservedCredits);
        const attr=`data-id="${auction.kit}"`;
        const notice=plan.reachedAt!=null?`<p role="status">Цель ${formatCredits(plan.target)} кр. достигнута. Шлюз остановил продажи.</p>`:'';
        const progress=plan.active?`<p>Шлюз копит до ${formatCredits(plan.target)} кр. Осталось ${formatCredits(BigInt(plan.target)>free?BigInt(plan.target)-free:0n)} кр.</p>`:'';
        const controls=plan.active?button('Изменить цель','wave-kit-save',attr+' data-edit-goal')+button('Остановить накопление','wave-kit-stop',attr):
          button('Настроить накопление','wave-kit-save',attr);
        const buy=free>=1800n?'<label><input id="kitAutoChoice" type="checkbox"> Включить авторежим за 1 действие</label>'+button('Купить комплект · 1 800 кр.','wave-kit',attr):'';
        $("#corporation").insertAdjacentHTML("afterbegin",`<div class="item"><b>Аварийный комплект</b><p>GPU L1 и пустое хранилище L1 · цена 1 800 кр. · свободно ${formatCredits(free)} кр.</p>
          <p>Запас на содержание: ${plan.target?formatCredits(BigInt(plan.target)-1800n):'0'} кр.</p>${notice}${progress}${controls}${buy}</div>`);
      }
      for(const node of forecast.nodes.filter(n=>n.kind==='storage'&&!n.primary)) {
        const move=canManage&&node.on&&stock.online&&node.units?button('Перенести на основной склад','wave-unload',`data-id="${node.id}"`):'';
        $("#corporation").insertAdjacentHTML("afterbegin",`<div class="item"><b>Купленное хранилище</b><p>${node.units}/${node.upgrade.current.capacity} · ${node.on?'Работает':'Выключено'}</p>${move}${storageUpgradeMarkup(node.upgrade,node.id,canManage&&stock.online&&!stock.debt)}</div>`);
      }
      for(const node of forecast.nodes.filter(n=>n.kind==='gpu'||n.kind==='support')) {
        const support=stock.training?.backdoors?.supports.find(s=>s.id===node.id);
        const release=support && stock.training.netrunner?stock.training.backdoors.links.filter(link=>link.support===node.id).map(link=>
          button('Снять свой бэкдор · шлюз '+link.gateway.slice(0,8)+' · 1 действие','wave-training',`data-command="release-backdoor" data-link="${esc(link.id)}" data-version="${stock.training.version}"`)).join(''):'';
        const slots=support?`<p>Слоты поддержки: ${support.used} из ${support.slots} занято</p>${release}`:'';
        const stop=support?.on && canManage?button('Выключить поддержку · 1 действие','wave-stop-support',`data-id="${node.id}"`):'';
        $("#corporation").insertAdjacentHTML("afterbegin",`<div class="item"><small>Узел ${esc(node.id.slice(0,8))} · ${node.on?'Работает':'Выключен'}</small>${slots}${stop}${storageUpgradeMarkup(node.upgrade,node.id,canManage&&stock.online&&!stock.debt,node.kind)}</div>`);
      }
      const controls=canManage?`<div class="actions"><label>Внешние данные для продажи <input id="gatewaySale" type="number" min="1" max="${stock.externalData}" value="${stock.externalData}"></label>
        ${button('Продать через шлюз · 1 действие','wave-sell')}
        ${stock.debt&&auction?.state!=='open'?button('Погасить долг · '+stock.debt+' кр.','wave-pay'):''}${!stock.debt?startButtons:''}</div>`:'';
      $("#corporation").insertAdjacentHTML("afterbegin",`<div class="item"><b>${stock.online?'Прогноз выручки':'Восстановление оборудования'}</b>
        <p>Долг: ${stock.debt} кр. · Свободно после погашения: ${esc(forecast.afterDebt)} кр. · Шлюз: ${stock.externalData}/120, следующее пополнение через ${remaining(forecast.nextGateway)} игровых мин.</p>
        <p>${forecastText}${problem?' Первый неоплаченный счёт: '+names[problem.kind]+' через '+remaining(forecast.problem.at)+' мин.':''}
        ${forecast.dayCost==null?'':' Содержание выбранного парка за сутки: '+forecast.dayCost+' кр.'}</p>${controls}</div>`);
    }
    for(const attempt of unresolved) {
      $("#corporation").insertAdjacentHTML("afterbegin",`<div class="item"><b>Ожидается квитанция по ставке</b>
        <p>Лот ${esc(attempt.lotId.slice(0,8))} · ${esc(attempt.amount)} кр. Повторная отправка использует тот же запрос.</p>
        ${button('Повторить отправку','wave-bid-retry',`data-id="${esc(attempt.requestId)}"`)}</div>`);
    }
  }
  if(state.wave?.training?.needsAppointment) $("#corporation").insertAdjacentHTML("afterbegin",
    '<p role="status">В компании нет директора или бухгалтера. Организатор должен назначить ответственного за расход ресурсов. Открытые заявки сохраняются.</p>');
  addProposalControls();const active = state.incidents.filter((incident) => !incident.finished_at); $("#incidents").innerHTML = active.length ? active.map(incidentCard).join("") : "<p class='muted'>Активных операций нет.</p>";
  renderMap();
  $("#rewards").innerHTML = state.rewards.length ? state.rewards.map((reward) => `<div class="item"><div class="row"><b>${esc(reward.type)}</b><span class="tag">${esc(reward.status)}</span></div><p>+${Number(reward.metadata?.personalCredits ?? Math.round(reward.credits * 0.2))} лично · +${reward.credits} в казну · +${reward.experience} опыта</p>${Object.entries(reward.metadata?.resourceDistribution || {}).map(([code,amount])=>`<small>${esc(code)} · лично ${Number(amount.personal)}, компании ${Number(amount.treasury)}</small>`).join("")}${reward.metadata?.loot?.description ? `<small>${esc(reward.metadata.loot.description)}</small>` : ""}${reward.metadata?.intel && Object.keys(reward.metadata.intel).length ? `<small>Разведданные: ${esc(JSON.stringify(reward.metadata.intel))}</small>` : ""}</div>`).join("") : "<p class='muted'>Наград пока нет.</p>";
  const cliNode=$("#cliNode");if(cliNode){const selected=cliNode.value;cliNode.innerHTML=state.nodes.map((node)=>`<option value="${node.id}">${esc(node.name)}</option>`).join("");if(state.nodes.some((node)=>node.id===selected))cliNode.value=selected;}renderDevelopment();addRechargeControls();if($("#specialization"))$("#specialization").value=state.player.specialization||"BALANCED";
  renderTraining();
  switchTab(activeTab);
  restoreDrafts(document, drafts); syncPendingActions();
}

let trainingRequest=10;
function transferLabel(amount) { return `Перенести до ${amount} ед. · 1 действие`; }
function transferReceiptText(r) {
  switch(r.status) {
    case "pending": return `Перенос ожидает доставки. Зарезервировано мест: ${r.reserved}.`;
    case "delivered": return `Доставлено ${r.delivered} из ${r.requested}. Резерв снят.`;
    case "revoked": return `Защитник отозвал сеанс до доставки. Доставлено 0 из ${r.requested}. Резерв снят.`;
    case "cancelled": return `Перенос отменён. Доставлено 0 из ${r.requested}. Резерв снят.`;
    default: return "Перенос принят до обновления. Точный итог не записан.";
  }
}
function openTransferHistory(company,before) {
  if(document.querySelector("#transferHistory")) return;
  const dialog=document.createElement("dialog");
  dialog.id="transferHistory";
  dialog.className="card";
  dialog.dataset.company=company;
  dialog.setAttribute("aria-labelledby","transferHistoryTitle");
  dialog.innerHTML='<h2 id="transferHistoryTitle">История квитанций</h2><div class="stack" data-list></div><p role="status"></p><div class="actions"><button type="button" data-more>Показать ещё</button><form method="dialog"><button>Закрыть</button></form></div>';
  const list=dialog.querySelector("[data-list]"),status=dialog.querySelector('[role="status"]'),more=dialog.querySelector("[data-more]");
  const session=token;
  async function loadPage() {
    more.disabled=true;
    status.textContent="Загружаем квитанции…";
    try {
      const page=await api("/wave1/transfer-receipts?"+new URLSearchParams({companyId:company,before}));
      if(!dialog.open || session!==token || company!==state?.wave?.corporationId) return;
      for(const receipt of page.receipts) {
        const entry=document.createElement("details"),label=document.createElement("summary"),result=document.createElement("p");
        label.textContent=`Квитанция №${receipt.version} · запрошено ${receipt.requested} ед.`;
        result.textContent=transferReceiptText(receipt);
        entry.className="item";
        entry.append(label,result);
        list.append(entry);
      }
      before=page.nextBefore;
      more.hidden=before===null;
      status.textContent=list.childElementCount?"":"Предыдущих квитанций пока нет.";
    } catch(error) {
      status.textContent=error.message;
      more.textContent="Повторить загрузку";
    } finally { more.disabled=false; }
  }
  more.onclick=()=>{more.textContent="Показать ещё";void loadPage();};
  dialog.addEventListener("close",()=>dialog.remove(),{once:true});
  document.body.append(dialog);
  dialog.showModal();
  void loadPage();
}

function renderTraining() {
  const wave = state.wave, t = wave?.training;
  const own=state.memoryApproval;
  const decision=own?`<p>Согласовал(а): ${esc(own.approvedByName)} · ${esc(own.companyName)} · ${esc(new Date(own.approvedAt).toLocaleString("ru-RU"))}</p>`:"";
  if (!t) {
    if(own) $("#profilePanel").insertAdjacentHTML("afterbegin",`<div id="trainingMemory" class="item"><b>Оперативная память I</b><p>Установлена · предел 22 действия</p>${decision}</div>`);
    return;
  }
  const control = (label, action, attrs = "") =>
    button(label, "wave-training", `data-command="${action}" data-version="${t.version}" ${attrs}`);
  let controls = "";
  const gateways=state.nodes.filter(n=>n.is_gateway && n.corporation_id && n.corporation_id!==wave.corporationId && n.owner_type==="PLAYER");
  if (wave.online && t.netrunner && t.canAct) {
    if (t.phase === "unknown") controls = control("Разведать учебный шлюз · 1 действие", "scan");
    if (t.phase === "known") controls = control("Открыть мини-игру · 2 действия", "play");
    if (t.phase === "playing") controls = (t.choices || []).map(node =>
      control(node, "move", `data-node="${esc(node)}"`)).join("");
    if (t.phase === "access") controls = control("Расшифровать хранилище · 1 действие", "decode");
    if (t.phase === "decoded") {
      const amount = Math.min(10, t.allowance, (wave.recovery?.storageUpgrade?.current.capacity??0)-wave.occupied-wave.reserved,t.availableStock);
      if (amount > 0) {
        const options=Array.from({length:10},(_,i)=>`<option value="${i+1}"${trainingRequest===i+1?" selected":""}>${i+1}</option>`).join("");
        controls=`<label>Запрос <select id="trainingRequest">${options}</select></label>` +
          control(transferLabel(Math.min(trainingRequest,amount)),"transfer",`data-limit="${amount}" data-amount="${trainingRequest}"`);
      } else {
        controls = t.protected ? "Действует защита новой компании на первые 48 игровых часов." : "Для переноса нужны свободные места, запас цели и суточная квота.";
      }
    }
    if (["unknown","known","access","decoded"].includes(t.phase)) {
      controls += gateways.map(n=>control("Разведать · "+(n.corporation_name||n.name),"scan-gateway",`data-gateway="${esc(n.id)}"`)).join("");
      if(t.target) controls+=control("Разведать учебный шлюз","scan");
    }
  }
  const segmentGateway=activeSegmentGateway();
  if(t.canCancel) controls+=control("Отменить действие","cancel-action");
  if(t.canDisconnect) controls+=control("Отключиться","disconnect");
  if(segmentGateway) controls+=segmentLink(segmentGateway);
  const status = !wave.online ? "Оборудование отключено." : !t.netrunner ? "Требуется допуск нетраннера от организатора." : !t.canAct ? "Учебный сеанс занят другим участником." : "";
  const position = t.phase === "playing" ? `<p>Пакет в ${esc(t.position)}. Выберите соседний узел и дойдите до EXIT.${t.blocked?.length ? " Заблокировано: "+esc(t.blocked.join(", ")) : ""}</p>` : "";
  $("#incidents").insertAdjacentHTML("afterbegin", `<div id="trainingRaid" class="item"><b>${t.target?"Операция против компании":"Учебная операция"}${Number.isInteger(t.rewardLevel) && !["unknown","scanning"].includes(t.phase) ? " · шлюз L"+t.rewardLevel : ""}</b><p>Действия: ${t.actions}/${t.cap} · Доступно по квоте: ${t.allowance}/${t.capQuota??30}</p><p>${esc(t.message)} ${t.seconds===null?"":`Осталось ${t.seconds} с.`}</p>${position}<div class="actions">${controls}</div>${esc(status)}</div>`);
  if(t.latestTransfer) {
    const {receipt}=t.latestTransfer;
    $("#trainingRaid").insertAdjacentHTML("beforeend",`<p data-transfer-receipt role="status"><b>Квитанция переноса №${receipt.version}</b> · ${esc(transferReceiptText(receipt))}</p>`+
      button("Проверить результат переноса","wave-transfer-receipt",`data-version="${receipt.version}"`)+
      button("История квитанций","wave-transfer-history"));
  }
  const req=t.memoryRequest, waiting=req?.status==='pending';
  const statusText={pending:'Заявка на согласовании',rejected:'Заявка отклонена',cancelled:'Заявка отменена'};
  const requestButton=waiting
    ? button("Отменить заявку","data-decision",`data-command="cancel-memory" data-id="${req.id}"`,"ghost")
    : button("Запросить 10 данных","data-request");
  $("#profilePanel").insertAdjacentHTML("afterbegin", `<div id="trainingMemory" class="item"><b>Оперативная память I</b><p>Действия: ${t.actions}/${t.cap}</p>${t.memory?"Установлена · предел 22 действия"+decision:`<p>Предел действий увеличится с 20 до 22. При одобрении компания предоставит 10 данных. С вашего счёта спишутся 300 кредитов и 1 действие.</p><p>${statusText[req?.status]||""}</p>${requestButton}`}</div>`);
  if(t.recentApprovals?.length) {
    const receipts=t.recentApprovals.map(r=>`<div class="item"><b>${esc(r.applicantName)} · Оперативная память I</b>
      <p>10 данных · Согласовал(а): ${esc(r.approvedByName)}${r.applicantId===r.approvedById?" (своя заявка)":""} · ${esc(new Date(r.approvedAt).toLocaleString("ru-RU"))}</p></div>`).join("");
    $("#corporation").insertAdjacentHTML("afterbegin",`<section id="memoryReceipts"><h3>Согласованные расходы данных</h3>${receipts}</section>`);
  }
  if(t.pendingMemory?.length) {
    const budget=t.memoryBudget;
    const available=budget.available>=budget.unitCost;
    const rows=t.pendingMemory.map(r=>`<div class="item"><b>${esc(r.display_name)} · Оперативная память I</b><p>10 данных компании. Заявитель оплачивает 300 кредитов и 1 действие.</p><div class="actions">
      ${button("Одобрить","data-decision",`data-command="approve-memory" data-id="${r.id}" ${available?"":"disabled"}`)}
      ${button("Отклонить","data-decision",`data-command="reject-memory" data-id="${r.id}"`,"ghost")}</div></div>`).join("");
    $("#corporation").insertAdjacentHTML("afterbegin",`<section id="memoryQueue"><h3>Заявки на данные</h3><p>Доступно: ${budget.available} · Запрошено: ${budget.requested}. Данные списываются при одобрении.</p>${rows}</section>`);
  }
}

function memberActions(corp,member) {
  const director=corp.role==='OWNER', deputy=corp.role==='DEPUTY';
  if(member.id===state.player.id || (!director&&!deputy) || member.role==='OWNER' || (deputy&&member.role==='DEPUTY')) return '';
  const target=`data-id="${member.id}"`;
  const change=(title,role)=>button(title,'member-role',target+` data-role="${role}"`,'ghost');
  const controls=[];
  if(member.role==='MEMBER') controls.push(change('Назначить офицером','OFFICER'));
  else controls.push(change(member.role==='DEPUTY'?'Снять с должности заместителя':'Сделать участником','MEMBER'));
  if(state.wave && director && member.role!=='DEPUTY' && corp.members.filter(m=>m.role==='DEPUTY').length<2)
    controls.push(change('Назначить заместителем директора','DEPUTY'));
  if(director) controls.push(button('Передать должность директора','transfer-owner',target,'ghost'));
  controls.push(button('Исключить','remove-member',target,'danger'));
  return `<div class="member-actions">${controls.join('')}</div>`;
}

function payrollControls(corp, member) {
  const actor = corp.members.find(m => m.id === state.player.id);
  const managed = corp.members.length > 1 && corp.members.some(m => ['OWNER','DEPUTY'].includes(m.role));
  const label = managed ? `Взлом: ${member.hack_credit_pct}% кредитов. ${state.wave?"Данные поступают компании.":member.hack_data_pct+"% добычи."} Покупка: ${member.purchase_pay} кр., улучшение: ${member.upgrade_pay} кр.` : 'Корпоративные ставки действуют при наличии директора или заместителя и как минимум двух участников.';
  return `<small>${label}</small>` + (['OWNER','DEPUTY'].includes(actor?.role) || actor?.accountant
    ? button('Настроить выплаты','edit-payroll',`data-id="${member.id}"`,'ghost') : '');
}
const payrollFields = ['hack_credit_pct','hack_data_pct','purchase_pay','upgrade_pay'];
let editingPay = null;
function openPayroll(id) {
  const member = state.corporation.members.find(m => m.id === id);
  if (!member) return;
  editingPay = {id,version:member.payroll_version,owner:['OWNER','DEPUTY'].includes(state.corporation.role)};
  const form = $('#payrollForm');
  form.elements.hack_data_pct.closest('label').hidden=!!state.wave;
  for(const key of payrollFields) form.elements[key].value = member[key];
  form.elements.accountant.checked = member.accountant;
  $('#accountantField').hidden = !editingPay.owner;
  $('#payrollTitle').textContent = 'Выплаты · ' + member.display_name;
  $('#payrollError').textContent = '';
  $('#payrollDialog').showModal();
}
$('#cancelPayroll').onclick = () => $('#payrollDialog').close();
$('#payrollForm').onsubmit = async event => {
  event.preventDefault();
  const form = event.target, target = editingPay, submit = form.querySelector('[type=submit]');
  submit.disabled = true;
  try {
    const data = Object.fromEntries(payrollFields.map(key => [key,form.elements[key].valueAsNumber]));
    if(state.wave) delete data.hack_data_pct;
    if(target.owner) data.accountant = form.elements.accountant.checked;
    await api('/corporations/members/'+target.id+'/payroll',{method:'PATCH',body:JSON.stringify({...data,version:target.version})});
    $('#payrollDialog').close();await refresh();notice('Ставки сохранены');
  } catch(error) { $('#payrollError').textContent = error.message; }
  finally { submit.disabled = false; }
};
async function action(name, element) {
  const id = element?.dataset.id;
  const key = actionKey(name, element);
  if (pendingActions.has(key)) return;
  pendingActions.add(key); syncPendingActions();
  try {
    const instant=['wave-sale-withdraw','wave-auto','wave-mode','wave-kit-stop','wave-sell','wave-pay','wave-start','wave-stop-support','wave-restore','wave-minimum','data-decision','member-role','invite','accept-invite','decline-invite','cancel-invite'];
    if(state?.wave && (instant.includes(name) || (name==='wave-training' && element.dataset.command==='release-backdoor'))) {
      const label=element.textContent.trim();
      if(!window.confirm('Подтвердить действие «'+label+'»?')) return;
    }
    if(name==='wave-replacement') {
      const companyId=state.wave.corporationId, key='replacement:'+companyId+':'+id;
      const send=cmd=>api('/wave1/replacement-storage',{method:'POST',body:JSON.stringify(cmd)});
      let cmd=JSON.parse(sessionStorage.getItem(key)||'null');
      if(!cmd) cmd={action:'preview',companyId,sale:id,requestId:clientUUID()};
      try {
        let result=await send(cmd);
        while(result.preview) {
          const q=result.preview;
          const when=q.online?'Работа начнётся сразу.':'Для запуска включите GPU и склад.';
          const warning=q.missing!=='0'?` До суточного запаса на содержание не хватает ${q.missing} кр.`:'';
          if(!window.confirm(`Купить основной склад L1 за ${q.price} кр., 0 данных и 1 действие? Оплата работы: ${q.workPay} кр. Останется ${q.freeAfter} свободных кредитов. Начальный запас 0/${q.capacity}. Выпуск ${q.production} ед./ч, содержание ${q.upkeep} кр./ч работы. ${when}${warning}`)) {
            sessionStorage.removeItem(key);return;
          }
          cmd={...cmd,action:'confirm',quote:result.quote};
          sessionStorage.setItem(key,JSON.stringify(cmd));
          result=await send(cmd);
        }
        sessionStorage.removeItem(key);
        notice('Основной склад L1 куплен. Квитанция '+result.requestId);
      } catch(error) {
        if(error.status>=400 && error.status<500) sessionStorage.removeItem(key);
        throw error;
      } finally { await refresh(); }
      return;
    }
    if(name==='wave-sale-accept') {
      const companyId=state.wave.corporationId, offer=state.wave.sales.offers.find(o=>o.id===id);
      const send=payload=>api('/wave1/sales',{method:'POST',body:JSON.stringify({companyId,proposalId:id,...payload})});
      const key='sale-confirm:'+companyId+':'+id;
      let cmd=JSON.parse(sessionStorage.getItem(key)||'null');
      let quote=cmd?null:await send({action:'preview'});
      try {
        for(;;) {
          if(quote) {
            if(!window.confirm(`Купить «${quote.name}» за ${quote.price} кр.? При выставлении было ${offer.stored_units} ед. данных. Сейчас перейдёт ${quote.units} ед. данных. Долг за обслуживание — ${quote.debt} кр., срок оплаты — через 1 игровой час.`)) return;
            cmd={action:'accept',requestId:clientUUID(),price:quote.price,units:quote.units,debt:quote.debt};
            sessionStorage.setItem(key,JSON.stringify(cmd));
          }
          try {
            const r=await send(cmd);
            sessionStorage.removeItem(key);
            notice('Покупка подтверждена. Квитанция '+r.requestId);
            break;
          } catch(error) {
            if(error.status) sessionStorage.removeItem(key);
            if(!error.preview) throw error;
            quote=error.preview;
          }
        }
      } finally { await refresh(); }
      return;
    }
    if(name==='wave-sale-create' || name==='wave-sale-withdraw') {
      const companyId=state.wave.corporationId;
      let cmd;
      if(name==='wave-sale-create') {
        const q=state.wave.sales.nodes.find(n=>n.node===id);
        const buyerName=window.prompt('Точное название компании покупателя')?.trim();
        if(!buyerName || !window.confirm(`Предложить «${q.name}» компании «${buyerName}» за ${q.price} кр.? С узлом перейдёт ${q.units} ед. данных. Предложение действует 24 игровых часа.`)) return;
        cmd={action:'create',companyId,node:id,buyerName,price:q.price,units:q.units,requestId:clientUUID()};
      } else {
        cmd={action:'withdraw',companyId,proposalId:id};
      }
      try { await api('/wave1/sales',{method:'POST',body:JSON.stringify(cmd)}); }
      finally { await refresh(); }
      notice(name==='wave-sale-create'?'Предложение отправлено':'Предложение отозвано');
      return;
    }
    if(name==="data-request" || name==="data-decision") {
      const command=name==="data-request"?{action:"request-memory",requestId:clientUUID()}:{action:element.dataset.command,requestId:id};
      await api("/wave1/training",{method:"POST",body:JSON.stringify(command)});
      await refresh();
      notice({"request-memory":"Заявка отправлена компании","approve-memory":"Улучшение установлено","reject-memory":"Заявка отклонена","cancel-memory":"Заявка отменена"}[command.action]);
      return;
    }
    if(name==="wave-transfer-history") {
      const latest=state.wave?.training?.latestTransfer;
      if(latest) openTransferHistory(state.wave.corporationId,latest.receipt.version);
      return;
    }
    if (name === "wave-transfer-receipt") {
      const transfer=state.wave?.training?.latestTransfer;
      if(!transfer || Number(element.dataset.version)!==transfer.command.version) return;
      const session=token,company=state.wave.corporationId;
      const receipt=await api("/wave1/training",{method:"POST",body:JSON.stringify(transfer.command)});
      await refresh();
      if(token===session && state.wave?.corporationId===company) notice(transferReceiptText(receipt));
      return;
    }
    if (name === "wave-training") {
      const payload = {action:element.dataset.command,version:Number(element.dataset.version)};
      if(payload.action==="disconnect" && state.wave.training.phase==="transferring" &&
        !confirm("Отключиться и отменить незавершённый вывоз? Данные останутся у цели, резерв на вашем складе освободится.")) return;
      if (element.dataset.gateway) {
        if(payload.action==="scan-gateway") payload.action="scan";
        payload.gateway=element.dataset.gateway;
      }
      if (element.dataset.support) payload.support=element.dataset.support;
      if (element.dataset.link) payload.link=element.dataset.link;
      if (element.dataset.node) payload.node=element.dataset.node;
      if (element.dataset.amount) payload.amount=Number(element.dataset.amount);
      try {
        await api("/wave1/training",{method:"POST",body:JSON.stringify(payload)});
      } finally { await refresh(); }
      return;
    }
    if(name==='wave-bid' || name==='wave-bid-retry') {
      const session=token, company=state.wave.corporationId;
      const isCurrent=()=>token===session && state?.wave?.corporationId===company;
      const outbox=bidOutbox(localStorage,state.player.id,company);
      const post=payload=>api('/wave1/bids',{method:'POST',body:JSON.stringify(payload)});
      const sender=input=>command=>outbox.send({companyId:company,...input,...command},post);
      let receipt;
      try {
        const pending=outbox.pending();
        const saved=name==='wave-bid-retry'?pending.find(p=>p.requestId===id):pending.find(p=>p.lotId===id);
        const lotId=saved?.lotId??id;
        const lot=state.wave.auction.lots.find(l=>l.id===lotId);
        if(!saved && (name==='wave-bid-retry' || !lot)) return;
        const sendForAmount=(amount,requestId=clientUUID())=>sender({requestId,lotId,amount});
        receipt=await placeAuctionBid(lot,sendForAmount,isCurrent,saved);
      } catch(error) {
        if(isCurrent()) notice((name==='wave-bid-retry' && error.code?'Ставка не принята. ':'')+error.message,true);
        return;
      } finally {
        if(isCurrent()) render();
      }
      if(isCurrent()) {
        if(receipt) notice('Ставка '+receipt.amount+' кр. по лоту '+receipt.lotId.slice(0,8)+' принята. Квитанция '+receipt.requestId.slice(0,8)+'.');
        await refresh();
      }
      return;
    }
    if(['wave-kit-save','wave-kit-stop','wave-kit','wave-unload','wave-sell','wave-pay','wave-start','wave-stop-support','wave-publish','wave-restore','wave-minimum'].includes(name)) {
      const command={action:name.slice(5),requestId:element.dataset.requestId||clientUUID()};
      element.dataset.requestId=command.requestId;
      if(name==='wave-sell') command.amount=Number($("#gatewaySale").value);
      if(name==='wave-kit-save') {
        const edit=element.hasAttribute('data-edit-goal');
        const target=BigInt(state.wave.auction.kitSaving.target??1800);
        const value=edit
          ? window.prompt('Новая цель накопления в кредитах (от 1 800)',String(target))
          : window.prompt('Сколько кредитов оставить на содержание сверх цены 1 800?',String(target-1800n));
        if(value===null) return;
        const amount=Number(value)+(edit?0:1800);
        if(!/^\d+$/.test(value)||!Number.isSafeInteger(amount)||amount<1800)
          throw new Error(edit?'Введите целую сумму от 1 800 кредитов':'Введите целое число кредитов от нуля');
        command.amount=amount;
      }
      if(['wave-start','wave-stop-support','wave-unload','wave-kit','wave-kit-save','wave-kit-stop'].includes(name)) command.node=id;
      if(name==='wave-unload') {const units=window.prompt('Сколько данных перенести за 1 действие?');if(!units) return;command.amount=Number(units);}
      if(name==='wave-kit') {
        command.auto=!!document.querySelector('#kitAutoChoice')?.checked;
        if(!window.confirm('Купить GPU L1 и пустое хранилище L1 за 1 800 кредитов'+(command.auto?' и включить авторежим за 1 действие?':'?'))) return;
      }
      if(['wave-publish','wave-restore','wave-minimum'].includes(name)) command.caseId=state.wave.auction.caseId;
      if(name==='wave-publish'&&!window.confirm('Опубликовать лот? На время торгов погашение долга и включение серверов будут заблокированы.')) return;
      await api('/wave1/recovery',{method:'POST',body:JSON.stringify(command)});
    }
    if (name === "wave-auto") await api("/wave1/storage-mode",{method:"POST",body:JSON.stringify({mode:"auto"})});
    if(name==="wave-fund") {
      const key=fundingKey(id);
      let cmd=JSON.parse(sessionStorage.getItem(key)||'null');
      const node=state.wave.recovery.nodes.find(n=>n.id===id);
      if(!cmd) {
        const q=node.primary?state.wave.recovery.storageUpgrade:node.upgrade;
        const previousCredits=q.paidCredits??0,previousData=q.paidData??0;
        const credits=window.prompt('Взнос из свободной казны, кр.',String(q.credits-previousCredits));
        if(credits===null) return;
        const data=window.prompt('Взнос из корпоративного запаса, данных',String(q.data-previousData));
        if(data===null) return;
        if(![credits,data].every(s=>/^\d+$/.test(s.trim())&&Number.isSafeInteger(Number(s)))||(!Number(credits)&&!Number(data)))
          throw new Error('Введите ненулевой взнос целыми кредитами или данными');
        const leftCredits=q.credits-previousCredits-Number(credits),leftData=q.data-previousData-Number(data);
        if(leftCredits<0||leftData<0) throw new Error('Взнос превышает остаток проекта');
        const outcome=leftCredits||leftData?`После взноса останется ${leftCredits} кр. и ${leftData} данных.`:`Будет установлен L${q.next.level}. Завершение расходует 1 действие.`;
        if(!window.confirm(`Внести ${credits} кр. и ${data} корпоративных данных? ${outcome}`)) return;
        cmd={requestId:clientUUID(),node:id,credits:Number(credits),data:Number(data),priceCredits:q.credits,priceData:q.data,previousCredits,previousData};
        sessionStorage.setItem(key,JSON.stringify(cmd));
      }
      let receipt;
      try {receipt=await api(node.kind==='storage'?'/wave1/storage-upgrade':'/wave1/equipment-upgrade',{method:'POST',body:JSON.stringify(cmd)});}
      catch(error) {
        if(error.status>=400&&error.status<500) sessionStorage.removeItem(key);
        await refresh();throw error;
      }
      sessionStorage.removeItem(key);
      await refresh();notice(receipt.complete?(node.kind==='storage'?`Хранилище улучшено до L${receipt.level}`:`Установлен уровень L${receipt.level}`):'Взнос принят');return;
    }
    if (name === "wave-support") {
      const storageKey='wave-support:'+state.wave.corporationId+':'+state.player.id;
      const requestId=sessionStorage.getItem(storageKey)||clientUUID();
      const send=(action,quote)=>api("/wave1/support",{method:"POST",body:JSON.stringify({requestId,action,quote})});
      let result=await send('preview');
      while(result.preview) {
        const p=result.preview;
        const lines=[`Купить поддержку L1 за ${p.price} кр. и ${p.data} данных?`];
        if(p.workPay) lines.push(`Оплата работы участника: ${p.workPay} кр.`);
        lines.push(`После покупки в свободной казне: ${p.freeAfter} кр.`,`Содержание всех серверов за ближайшие 24 игровых часа: ${p.dayCost} кр.`);
        if(p.missing!=='0') lines.push(`На содержание не хватит ${p.missing} кр. Покупку можно подтвердить.`);
        const b=p.budget;
        lines.push(`Прогноз свободной казны через 24 игровых часа — ${formatCredits(b.freeAtEnd)} кр.`,
          `Выручка хранилищ +${b.revenue} кр., оплата содержания −${b.paidUpkeep} кр., долги купленных узлов −${b.paidDebts} кр.`,
          `Если согласовать ожидающие заявки по мере наличия данных, уйдёт ${b.used} из ${b.requested} данных.`,
          `За прошлые сутки украдено ${b.observedLoss} данных. При повторении краж в те же часы прогноз потерь — ${b.stolen}.`);
        if(b.unpaid!=='0') lines.push(`Прогнозируется отключение. Неоплаченные счета — ${b.unpaid} кр.`);
        if(!window.confirm(lines.join('\n'))) {sessionStorage.removeItem(storageKey);return;}
        sessionStorage.setItem(storageKey,requestId);
        result=await send('confirm',result.quote);
      }
      sessionStorage.removeItem(storageKey);
      await refresh();notice(result.created?'Поддержка L1 куплена':'Покупка уже выполнена');return;
    }
    if (name === "wave-mode") await api("/wave1/storage-mode",{method:"POST",body:JSON.stringify({mode:state.wave.mode==="monetize"?"accumulate":"monetize"})});
    if (name === "edit-payroll") {openPayroll(id);return;}
    if (name === "copy-recovery") { await navigator.clipboard.writeText(element.dataset.code); notice("Код скопирован"); return; }
    if (name === "create-corp") await api("/corporations", { method: "POST", body: JSON.stringify({ name: $("#corpName").value }) });
    if (name === "accept-invite") await api(`/corporations/invitations/${id}/accept`, { method: "POST" });
    if (name === "decline-invite") await api(`/corporations/invitations/${id}/decline`, { method: "POST",body:"{}" });
    if (name === "invite") await api("/corporations/invitations", { method: "POST", body: JSON.stringify({ playerName: $("#inviteName").value }) });
    if (name === "buy-node") await api("/nodes", { method: "POST", body: JSON.stringify({ name: $("#nodeName").value,templateCode:$("#nodeTemplate")?.value||"EDGE",idempotencyKey:clientUUID() }) });
    if (name === "upgrade-corp") await api("/corporations/upgrade", { method: "POST", body: JSON.stringify({idempotencyKey:clientUUID()}) });
    if (name === "upgrade-node") await api(`/nodes/${id}/upgrade`, { method: "POST", body: JSON.stringify({upgradeType:element.dataset.upgradeType||"firewall",idempotencyKey:clientUUID()}) });
    if(name==="archive-node"){if(!confirm("Архивировать сервер? Во время архивации он исчезнет из доступных целей."))return;await api(`/nodes/${id}/archive`,{method:"POST",body:JSON.stringify({reason:"Архивация владельцем"})});}
    if(name==="sell-node"){if(!confirm("Продать архивированный сервер? Это действие нельзя отменить."))return;await api(`/nodes/${id}/sell`,{method:"POST",body:"{}"});mapSelected=null;}
    if(name==="member-role")await api(`/corporations/me/members/${id}`,{method:"PATCH",body:JSON.stringify({role:element.dataset.role,action:"ROLE",reason:"Изменение роли владельцем"})});
    if(name==="transfer-owner"){if(!confirm("Передать этому участнику роль OWNER?"))return;await api(`/corporations/me/members/${id}`,{method:"PATCH",body:JSON.stringify({action:"TRANSFER_OWNER",reason:"Передача владельца"})});}
    if(name==="remove-member"){if(!confirm("Исключить участника из корпорации?"))return;await api(`/corporations/me/members/${id}`,{method:"PATCH",body:JSON.stringify({action:"REMOVE",reason:"Решение владельца"})});}
    if(name==="leave-corp"){
      if(!confirm("Выйти из корпорации?"))return;
      await api("/corporations/me/leave",{method:"POST",body:JSON.stringify(state.wave?{choice:"keep",units:0,membershipId:state.corporation.membershipId,requestId:clientUUID()}:{})});
    }
    if(name==="request-item")await api("/profile/requests",{method:"POST",body:JSON.stringify({kind:element.dataset.kind,itemCode:element.dataset.code,fundingType:element.dataset.funding})});
    if(name==="change-specialization")await api("/profile/specialization",{method:"PATCH",body:JSON.stringify({specialization:$("#specialization").value})});
    if(name==="equip-item"||name==="unequip-item")await api(`/profile/items/${id}/${name==="equip-item"?"equip":"unequip"}`,{method:"POST",body:"{}"});
    if(name==="recharge-script")await api(`/profile/items/${id}/recharge`,{method:"POST",body:"{}"});
    if(name==="corp-approve-request"||name==="corp-reject-request")await api(`/corporations/approval-requests/${id}/${name==="corp-approve-request"?"approve":"reject"}`,{method:"POST",body:JSON.stringify({reason:name==="corp-approve-request"?"Согласовано корпорацией":"Отклонено корпорацией"})});
    if(name==="create-proposal")await api("/corporations/proposals",{method:"POST",body:JSON.stringify({proposalType:$("#proposalType").value,targetNodeId:$("#proposalType").value==="SERVER_UPGRADE"?$("#proposalNode").value:null,upgradeType:$("#proposalUpgrade").value})});
    if(["approve-proposal","reject-proposal","cancel-proposal"].includes(name))await api(`/corporations/proposals/${id}/${name.split("-")[0]}`,{method:"POST",body:JSON.stringify({reason:"Решение в панели корпорации"})});
    if(name==="use-script")await api(`/incidents/${id}/scripts/${element.dataset.itemId}/use`,{method:"POST",body:"{}"});
    if(name==="corporate-contribution")await api(`/incidents/${id}/corporate-contribution`,{method:"POST",body:"{}"});
    if (name === "clear-raid-server") {
      sessionStorage.removeItem(targetKey());mapSignature='';renderMap();return;
    }
    if (name === "choose-raid-server") {
      const selected=state.nodes.find(n=>n.id===id && n.map_internal && n.map_gateway_id && n.corporation_id!==state.corporation?.id);
      if(!selected) {await refresh();return;}
      sessionStorage.setItem(targetKey(),selected.id);
      if(activeSegmentGateway()===selected.map_gateway_id) {
        location.assign('/segment.html?gateway='+encodeURIComponent(selected.map_gateway_id)+'#node-'+encodeURIComponent(selected.id));
      } else {
        mapSelected=selected.map_gateway_id;mapSignature='';renderMap();
        notice('Выбран сервер «'+selected.name+'». Откройте сеанс через его шлюз.');
      }
      return;
    }
    if (name === "select-node") { mapSelected = id; renderMap(); return; }
    if (name === "attack") {
      if (state?.wave?.training) {
        await api("/incidents",{method:"POST",body:JSON.stringify({targetNodeId:id,version:state.wave.training.version})});
        await refresh();switchTab("game");$("#trainingRaid")?.scrollIntoView();return;
      }
      const started = await api("/incidents", { method: "POST", body: JSON.stringify({ targetNodeId: id }) });
      await refresh(); notice("Операция выполнена");
      focusIncident(started.id);
      return;
    }
    if (name === "abort-attack") { if (!confirm("Прервать эту атаку? Прогресс будет потерян, награда не начисляется.")) return; await api(`/incidents/${id}/abort`, { method: "POST", body: "{}" }); }
    if (name === "claim") await api(`/incidents/${id}/claim`, { method: "POST", body: "{}" });
    if (name === "game-command") { const payload = { actionId:clientUUID(),command: element.dataset.command, offset: element.dataset.offset, value: element.dataset.value, node: element.dataset.node, packetId: element.dataset.packetId, edgeId: element.dataset.edgeId, itemId: element.dataset.itemId }; const outcome = await api(`/incidents/${id}/action`, { method: "POST", body: JSON.stringify(payload) }); notice(outcome.result?.message || "Команда выполнена", outcome.result?.success === false && !outcome.incident.finished_at); if (updateIncident(outcome)) return; }
    const cleared = {"create-corp":["corpName"],invite:["inviteName"],"buy-node":["nodeName"],"change-specialization":["specialization"]}[name] || [];
    cleared.forEach(id=>dirtyControls.delete(id));
    await refresh(); if (name !== "game-command") notice("Операция выполнена");
  } catch (error) { notice(error.message, true); }
  finally { pendingActions.delete(key); syncPendingActions(); }
}
function cliPrint(lines){const output=$("#cliOutput");if(!output)return;output.textContent=`${output.textContent}\n${(Array.isArray(lines)?lines:[lines]).join("\n")}`.trim();output.scrollTop=output.scrollHeight;}
async function runCli(input){const source=String(input||"").trim();if(!source)return;cliPrint(`> ${source}`);cliHistory.push(source);cliHistoryIndex=cliHistory.length;try{const response=await api("/cli",{method:"POST",body:JSON.stringify({input:source,currentPath:cliPath,nodeId:$("#cliNode")?.value})});cliPath=response.currentPath||cliPath;if(response.output?.length)cliPrint(response.output);const a=response.action;if(a?.type==="ATTACK"){const started=await api("/incidents",{method:"POST",body:JSON.stringify({targetNodeId:a.targetNodeId,version:state.wave?.training?.version})});if(started.id){cliPrint(`INCIDENT ${started.id} STARTED`);focusIncident(started.id);}else{cliPrint("Разведка шлюза запущена");await refresh();}}if(a?.type==="CLAIM")await api(`/incidents/${a.incidentId}/claim`,{method:"POST",body:"{}"});if(a?.type==="FOCUS")focusIncident(a.incidentId);if(a?.type==="BUY_SERVER")await api("/nodes",{method:"POST",body:JSON.stringify({templateCode:a.templateCode,name:a.name,idempotencyKey:clientUUID()})});if(a?.type==="UPGRADE")await api(`/nodes/${a.nodeId}/upgrade`,{method:"POST",body:JSON.stringify({upgradeType:a.upgradeType,idempotencyKey:clientUUID()})});if(a?.type==="WATCHLIST_ADD")await api("/watchlist",{method:"POST",body:JSON.stringify({signature:a.signature,quality:1})});if(a?.type==="CLEAR")$("#cliOutput").textContent="";if(a?.type==="EXIT")switchTab("game");await refresh();}catch(error){cliPrint(`ERROR: ${error.message}`);}}
document.addEventListener("click", (event) => { const tab = event.target.closest("[data-tab]"); if (tab) switchTab(tab.dataset.tab, true, event.detail===0); const target = event.target.closest("[data-action]"); if (target) action(target.dataset.action, target); });
document.addEventListener("pointerdown", beginMapDrag);
document.addEventListener("pointermove", moveMapDrag, { passive: false });
document.addEventListener("pointerup", endMapDrag);
document.addEventListener("pointercancel", endMapDrag);
document.addEventListener("input", (event) => { if (event.target.id === "mapSearch") { mapQuery = event.target.value; renderMap(true); } });
document.addEventListener("change", (event) => { if (event.target.id === "mapKind") { mapKind = event.target.value; renderMap(); } });
document.addEventListener("change", event => {
  if(event.target.id!=="trainingRequest") return;
  trainingRequest=Number(event.target.value);
  const transfer=$('#trainingRaid [data-command="transfer"]');
  transfer.dataset.amount=String(trainingRequest);
  transfer.textContent=transferLabel(Math.min(trainingRequest,Number(transfer.dataset.limit)));
});
$("#refresh").onclick = () => { return refresh(); }; $("#logout").onclick = () => logout();
$("#cliForm").onsubmit=(event)=>{event.preventDefault();const input=$("#cliInput");const value=input.value;input.value="";runCli(value);};
$("#cliInput").onkeydown=(event)=>{if(event.key==="ArrowUp"){event.preventDefault();cliHistoryIndex=Math.max(0,cliHistoryIndex-1);event.target.value=cliHistory[cliHistoryIndex]||"";}if(event.key==="ArrowDown"){event.preventDefault();cliHistoryIndex=Math.min(cliHistory.length,cliHistoryIndex+1);event.target.value=cliHistory[cliHistoryIndex]||"";}if(event.key==="Tab"){event.preventDefault();const commands=["help","whoami","status","corporation","nodes","incidents","focus","ls","cd","pwd","cat","connect","respond","block","buy_server","upgrade","watchlist","clear","exit"];const match=commands.find((item)=>item.startsWith(event.target.value.toLowerCase()));if(match)event.target.value=match;}};
let eventReconnectTimer;
let eventConnectionGeneration = 0;

function stopEvents() {
  eventConnectionGeneration++;
  clearTimeout(eventReconnectTimer);
  eventReconnectTimer = undefined;
  events?.close();
  events = null;
}

function logout(revoke = true) {
  document.querySelector("#transferHistory")?.close();
  stopEvents();
  document.querySelector("#bidWarning")?.close();
  $("#payrollDialog").close();
  dirtyControls.clear();
  mapSignature = "";
  mapSelected = null;
  mapQuery = "";
  mapKind = "all";
  $("#accountRecovery").hidden = true;
  $("#accountRecovery").replaceChildren();
  if (revoke && token) api("/auth/logout", { method: "POST", body: "{}" }).catch(() => {});
  if (localStorage.getItem("hvdToken") === token) localStorage.removeItem("hvdToken");
  token = "";
  state = null;
  eventRevision++;
  $("#app").hidden = true;
  $("#login").hidden = false;
  $("#connection").textContent = "Не подключено";
}

async function connectEvents(retryDelay = 3000) {
  stopEvents();
  const sessionToken = token;
  if (!sessionToken) return;
  const generation = eventConnectionGeneration;
  const isCurrent = () => token === sessionToken && generation === eventConnectionGeneration;
  function retry(delay) {
    if (!isCurrent()) return;
    clearTimeout(eventReconnectTimer);
    eventReconnectTimer = setTimeout(() => {
      if (isCurrent()) void connectEvents(Math.min(delay * 2, 60000));
    }, delay);
  }
  try {
    const { ticket } = await api("/events-ticket", { method: "POST", body: "{}" });
    if (!isCurrent()) return;
    const stream = new EventSource(`/api/v1/events?ticket=${encodeURIComponent(ticket)}&compact=1`);
    events = stream;
    let opened = false;
    stream.onopen = () => { opened = true; };
    ["state.snapshot","gateway-discovery","incident","invitation","corporation","watchlist","reward","approval","game-session","emergency-stop"].forEach((name)=>stream.addEventListener(name,event=>{
      if (!isCurrent() || events !== stream) return;
      if (name === "incident") { try { if (updateIncident(JSON.parse(event.data).payload)) return; } catch {} }
      else eventRevision++;
      void refresh();
    }));
    stream.onerror = () => {
      if (!isCurrent() || events !== stream) return;
      stream.close();
      events = null;
      retry(opened ? 1500 : retryDelay);
    };
  } catch (error) {
    if (!isCurrent()) return;
    if (error.status === 401) {
      logout(false);
      $("#loginError").textContent = "Сессия истекла. Войдите снова.";
      return;
    }
    if (error.status === 408 || error.status === 429 || error.status >= 500 || !error.status) retry(retryDelay);
    else notice(error.message, true);
  }
}

async function acceptAuth(result) {
  stopEvents();
  state = null;
  eventRevision++;
  const sessionToken = result.accessToken;
  token = sessionToken;
  localStorage.setItem("hvdToken", token);
  await refresh();
  if (token !== sessionToken) return;
  void connectEvents();
  if (result.recoveryCode) showRecovery("#accountRecovery", result.recoveryCode);
}
const inviteFromLink = new URLSearchParams(location.hash.slice(1)).get("invite");
if (inviteFromLink) {
  $("#waveInvite").value = inviteFromLink;
  $("#waveInviteField").hidden = false;
  $("#registerForm").closest("details").open = true;
  history.replaceState(null, "", location.pathname + location.search);
}
fetch("/api/v1/health").then(r=>r.json()).then(health=>{
  $("#waveInviteField").hidden = !health.wave1;
  $("#waveInvite").required = Boolean(health.wave1);
}).catch(()=>{});
const clientPlatform = () => /Mobi/.test(navigator.userAgent) ? "mobile-web" : "desktop-web";
$("#loginForm").onsubmit = async (event) => { event.preventDefault(); $("#loginError").textContent = ""; try { const result = await api("/auth/login", { method: "POST", body: JSON.stringify({ username: $("#loginUsername").value, password: $("#loginPassword").value, clientPlatform: clientPlatform(),clientDeviceId }) }); await acceptAuth(result); } catch (error) { $("#loginError").textContent = error.message; } };
$("#registerForm").onsubmit = async (event) => { event.preventDefault(); $("#loginError").textContent = ""; const password = $("#registerPassword").value; if (password !== $("#registerPasswordConfirm").value) { $("#loginError").textContent = "Пароли не совпадают"; return; } try { const result = await api("/auth/register", { method: "POST", body: JSON.stringify({ username: $("#registerUsername").value, displayName: $("#registerDisplayName").value, invitationToken: $("#waveInvite").value, password, clientPlatform: clientPlatform(),clientDeviceId }) }); await acceptAuth(result); } catch (error) { $("#loginError").textContent = error.message; } };
$("#resetPasswordForm").onsubmit = async (event) => { event.preventDefault(); $("#loginError").textContent = ""; const newPassword = $("#resetNewPassword").value; if (newPassword !== $("#resetNewPasswordConfirm").value) { $("#loginError").textContent = "Пароли не совпадают"; return; } try { const result = await api("/auth/password/reset", { method: "POST", body: JSON.stringify({ username: $("#resetUsername").value, recoveryCode: $("#resetRecoveryCode").value, newPassword }) }); showRecovery("#loginRecovery", result.recoveryCode, "Пароль изменён. Сохраните новый код и войдите с новым паролем."); $("#loginUsername").value = $("#resetUsername").value; } catch (error) { $("#loginError").textContent = error.message; } };
$("#recoveryCode").onclick = async () => { try { const result = await api("/auth/password/recovery-code", { method: "POST", body: "{}" }); showRecovery("#accountRecovery", result.recoveryCode); } catch (error) { notice(error.message, true); } };
// Preserve native form validation and prevent duplicate authentication submissions.
for (const id of ["loginForm", "registerForm", "resetPasswordForm"]) {
  const form = document.getElementById(id), submit = form.onsubmit;
  form.onsubmit = async event => {
    event.preventDefault();
    if (form.dataset.busy) return;
    form.dataset.busy = "true";
    const buttons = [...form.querySelectorAll("button")];
    buttons.forEach(button => { button.disabled = true; button.setAttribute("aria-busy", "true"); });
    try { await submit.call(form, event); }
    finally { delete form.dataset.busy; buttons.forEach(button => { button.disabled = false; button.removeAttribute("aria-busy"); }); }
  };
}
const savedSessionToken = token;
if (savedSessionToken) refresh().then(() => { if (token === savedSessionToken) void connectEvents(); });
setInterval(() => { if (token && (state?.wave?.training || state?.incidents.some((incident) => !incident.finished_at && incident.expires_at))) refresh(); }, 5000);
document.addEventListener("visibilitychange",()=>{if(token)api("/session/presence",{method:"POST",body:JSON.stringify({backgrounded:document.hidden})}).catch(()=>{});});

const editableTarget = (target) => target?.closest?.("input, textarea, select, [contenteditable='true'], .recovery-code");
document.addEventListener("contextmenu", (event) => { if (!editableTarget(event.target)) event.preventDefault(); });
document.addEventListener("dragstart", (event) => { if (!editableTarget(event.target)) event.preventDefault(); });
document.addEventListener("keydown", (event) => {
  if (editableTarget(event.target)) return;
  if ((event.ctrlKey || event.metaKey) && ["c", "s", "u", "p"].includes(event.key.toLowerCase())) event.preventDefault();
});
