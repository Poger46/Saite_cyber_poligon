import {memoryApprovals} from './memory-approvals.mjs';
import {waveMember} from './wave1-authority.mjs';
import {waveEnabled, createCompany, issueInvitation, admit, settle, gameTime} from './wave1.mjs';
import { activePayroll, awardComponents, payServerWork } from "./payroll.mjs";
import { walletValue } from "../../FRONT/credits.mjs";
import { hackPayout, splitHackCredits } from "../../FRONT/hack-payout.mjs";
import http from "node:http";
import { uuid } from "./uuid.mjs";
import { createReadStream, existsSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { extname, join, normalize, sep } from "node:path";
import { createHash, randomBytes, randomUUID, scrypt as scryptCallback, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { config } from "./config.mjs";
import { validateNewPassword, loginRateLimitError } from './auth-security.mjs';
import { createReadCache } from "./read-cache.mjs";
import { incidentAudience, persistEvents } from "./incident-events.mjs";
import { lockAttackAdmission } from "./attack-admission.mjs";
import { profileReference } from "./profile-reference.mjs";
import { request as sharedRequest, publish, subscribe, sweepLeader } from "./cluster-bus.mjs";
import { pool, readinessPool, tx as databaseTransaction, audit } from "./db.mjs";
import { admissionCountsSql, createEventWriter, createReadinessProbe } from "./load-resilience.mjs";
import { incidentHistorySql, incidentWinStatsSql } from "./history-queries.mjs";
import { createSessionAuthenticator } from './session-auth.mjs';
import { applyMinigameAction, createMission, gameOutcome, gameProgress, nextMissionStage } from "./minigames.mjs";
import { gatewayMap, readSegment, nodeVisibleToCorporation, segmentShouldReveal } from "./topology.mjs";
import {defenseView} from './raid-defense.mjs';
import {transferHistory} from './wave1-training.mjs';
import { antiFarmMultiplier, calculateReward, CLI_COMMANDS, DEFAULT_LIMITS, defaultVfs, difficultyRating, difficultyTier, findCatalogItem, ITEM_CATALOG, normalizeUpgrades, parseCli, safeVfsPath, scheduleAvailable, UPGRADE_TYPES, validateSystemTemplate } from "./platform.mjs";

const publicDir = fileURLToPath(new URL("../../FRONT", import.meta.url));
const streams = new Map();
async function tx(fn) {
  if (!waveEnabled) return databaseTransaction(fn);
  const discovered=new Set();
  const result=await databaseTransaction(async c=>{
    const record=id=>discovered.add(id);
    c.on('wave-gateway-discovered',record);
    try { return await fn(c); }
    finally { c.off('wave-gateway-discovered',record); }
  });
  for (const id of discovered) {
    // The durable map is already committed. Live events only ask members to refresh it.
    await corporationPlayerIds(pool,id).then(players=>broadcast(players,'gateway-discovery',{refresh:true}))
      .catch(error=>console.error('Gateway notification failed',error.code));
  }
  return result;
}
const serverTypes = new Set(["INFORMATION", "WALLET", "CLASSIFIED", "COMPONENTS", "RESEARCH", "INFRASTRUCTURE", "ARCHIVE", "DECOY"]);
const rewardTypes = {
  INFORMATION: "INTELLIGENCE", WALLET: "CREDITS", CLASSIFIED: "CLASSIFIED_DATA", COMPONENTS: "COMPONENTS",
  RESEARCH: "RESEARCH_DATA", INFRASTRUCTURE: "INFRASTRUCTURE", ARCHIVE: "ARCHIVE_DATA", DECOY: "SPECIAL_PRIZE"
};
const playerServerTemplates = Object.freeze([
  { code:"EDGE",name:"Пограничный вычислитель",serverType:"INFRASTRUCTURE",price:750,baseDifficulty:1 },
  { code:"DATA",name:"Хранилище данных",serverType:"INFORMATION",price:1000,baseDifficulty:1 },
  { code:"VAULT",name:"Защищённый сейф",serverType:"CLASSIFIED",price:1500,baseDifficulty:2 },
  { code:"COMPUTE",name:"Вычислительный кластер",serverType:"RESEARCH",price:1800,baseDifficulty:2 },
]);
const scrypt = promisify(scryptCallback);
const topologyCache = createReadCache();
const rankingCache = createReadCache(1000, 1);
function clearReferenceData() { topologyCache.clear(); rankingCache.clear(); }
function invalidateReferenceData() { clearReferenceData(); publish('invalidate'); }
subscribe('invalidate', clearReferenceData);
subscribe('packets', packets => {
  for (const { playerId, packet } of packets) for (const res of streams.get(playerId) || []) {
    // Reconnect and reload a snapshot instead of buffering indefinitely for slow clients.
    if (res.writableLength > 1024 * 1024) res.destroy(); else res.write(packet);
  }
});

const securityHeaders = {
  "content-security-policy": "default-src 'self'; connect-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; object-src 'none'; base-uri 'self'; frame-ancestors 'none'; form-action 'self'",
  "cross-origin-opener-policy": "same-origin",
  "cross-origin-resource-policy": "same-origin",
  "permissions-policy": "camera=(), microphone=(), geolocation=(), payment=(), usb=()",
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "x-robots-tag": "noindex, nofollow, noarchive, nosnippet, noimageindex",
};

const hash = (value) => createHash("sha256").update(`${config.tokenSecret}:${value}`).digest("hex");
const cleanSerial = (value) => String(value || "").trim().toUpperCase().replace(/\s+/g, "");
const iso = (value) => value instanceof Date ? value.toISOString() : value;
const safeEqual = (a, b) => {
  const x = Buffer.from(String(a || "")); const y = Buffer.from(String(b || ""));
  return x.length === y.length && timingSafeEqual(x, y);
};

function json(res, status, body) {
  if (res.invalidateReferenceData && status < 400) invalidateReferenceData();
  const data = JSON.stringify(body);
  res.writeHead(status, { ...securityHeaders, "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "content-length": Buffer.byteLength(data) });
  res.end(data);
}

function raw(res, status, contentType, data) {
  const body = Buffer.from(String(data));
  res.writeHead(status, { ...securityHeaders, "content-type": contentType, "cache-control": "no-store", "content-length": body.length });
  res.end(body);
}

function fail(status, code, message) { const e = new Error(message); e.status = status; e.code = code; throw e; }
function text(value, name, max = 64) {
  const result = String(value || "").trim();
  if (!result || result.length > max) fail(400, "VALIDATION_ERROR", `${name}: обязательное поле, максимум ${max} символов`);
  return result;
}
function integer(value, name, min, max) {
  const result = Number(value);
  if (!Number.isInteger(result) || result < min || result > max) fail(400, "VALIDATION_ERROR", `${name}: целое число ${min}–${max}`);
  return result;
}
function username(value) {
  const result = String(value || "").trim().toLowerCase();
  if (!/^[a-z0-9_.-]{3,32}$/.test(result)) fail(400, "INVALID_USERNAME", "Логин: 3–32 символа, латиница, цифры, точка, дефис или подчёркивание");
  return result;
}
function password(value) {
  const result = String(value || "");
  if (result.length < 8 || result.length > 128) fail(400, "INVALID_PASSWORD", "Пароль должен содержать от 8 до 128 символов");
  return result;
}
function clientAddress(req) {
  const peer = req.socket.remoteAddress || "unknown";
  const normalizedPeer = peer.startsWith("::ffff:") ? peer.slice(7) : peer;
  if (!config.trustProxy || (!config.trustedProxyIps.has(peer) && !config.trustedProxyIps.has(normalizedPeer))) return peer;
  const forwarded = String(req.headers["x-forwarded-for"] || "").split(",")[0].trim();
  return forwarded || peer;
}
async function limit(req, bucket, maximum, windowMs, discriminator = "") {
  const address = clientAddress(req); const key = `${bucket}:${address}:${String(discriminator).toLowerCase().slice(0,64)}`;
  if (!await sharedRequest('limit', { key, maximum, windowMs })) fail(429, "RATE_LIMITED", "Слишком много попыток. Повторите позже");
}
async function makePassword(passwordValue) { validateNewPassword(passwordValue); const salt = randomBytes(16).toString("hex"); const derived = await scrypt(passwordValue, salt, 64); return { salt, hash: Buffer.from(derived).toString("hex") }; }
function makeRecoveryCode() { const code = randomBytes(15).toString("base64url"); return { code, hash: hash(code) }; }
function recoveryCode(value) {
  const result = String(value || "").trim();
  if (!/^[A-Za-z0-9_-]{16,64}$/.test(result)) fail(400, "INVALID_RECOVERY_CODE", "Некорректный код восстановления");
  return result;
}
async function passwordMatches(passwordValue, salt, expected) {
  const derived = Buffer.from(await scrypt(passwordValue, salt || "00000000000000000000000000000000", 64)); const stored = Buffer.from(expected || "0".repeat(128), "hex");
  return derived.length === stored.length && timingSafeEqual(derived, stored);
}
async function body(req) {
  const chunks = []; let size = 0;
  for await (const chunk of req) { size += chunk.length; if (size > 1_000_000) fail(413, "BODY_TOO_LARGE", "Тело запроса слишком велико"); chunks.push(chunk); }
  if (!chunks.length) return {};
  try { return JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { fail(400, "INVALID_JSON", "Некорректный JSON"); }
}
function bearer(req) { return req.headers.authorization?.replace(/^Bearer\s+/i, "") || ""; }
function operator(req) {
  const supplied = req.headers["x-operator-token"] || req.headers.authorization?.replace(/^Bearer\s+/i, "");
  if (!safeEqual(supplied, config.operatorToken)) fail(401, "OPERATOR_AUTH_REQUIRED", "Нужен токен организатора");
}
const sessionAuthenticator = createSessionAuthenticator(pool);
async function playerAuth(req) {
  const token = bearer(req);
  if (!token) fail(401, "AUTH_REQUIRED", "Требуется вход");
  const player = await sessionAuthenticator.authenticate(hash(token));
  if (!player) fail(401, "SESSION_INVALID", "Сеанс истек или недействителен");
  return player;
}
async function makeEventTicket(playerId) {
  const ticket = randomBytes(24).toString("base64url");
  await sharedRequest('ticket-put', { key: hash(ticket), playerId });
  return ticket;
}
async function consumeEventTicket(value) {
  const record = await sharedRequest('ticket-take', { key: hash(String(value || "")) });
  if (!record || record.expiresAt < Date.now()) fail(401, "EVENT_TICKET_INVALID", "Канал событий необходимо переподключить");
  const player = (await pool.query("SELECT * FROM players WHERE id=$1 AND status='ACTIVE'", [record.playerId])).rows[0];
  if (!player) fail(401, "SESSION_INVALID", "Сеанс истек или недействителен");
  return player;
}
async function createPlayerSession(client, playerId, platform, deviceId = "browser") {
  const accessToken = randomBytes(32).toString("base64url"); const expiresAt = new Date(Date.now() + config.accessTtl * 1000);
  await client.query("UPDATE player_sessions SET revoked_at=now() WHERE player_id=$1 AND revoked_at IS NULL", [playerId]);
  await client.query("INSERT INTO player_sessions(id,player_id,token_hash,client_platform,client_device_id,expires_at) VALUES($1,$2,$3,$4,$5,$6)", [randomUUID(), playerId, hash(accessToken), text(platform || "web", "clientPlatform", 32), String(deviceId || "browser").slice(0,64), expiresAt]);
  return { accessToken, expiresAt: expiresAt.toISOString() };
}
async function membership(client, playerId, lock = false) {
  const { rows } = await client.query(`SELECT m.*, c.name corporation_name, c.credits, c.level, c.member_limit, c.server_slot_limit
    FROM corporation_memberships m JOIN corporations c ON c.id=m.corporation_id
    WHERE m.player_id=$1 AND m.status='ACTIVE' ${lock ? "FOR UPDATE OF m, c" : ""}`, [playerId]);
  return rows[0] || null;
}
// Close all due deliveries under the company lock before changing the roster or a rate.
async function managementMembership(client, playerId) {
  if (!waveEnabled) return membership(client, playerId, true);
  const prior = await membership(client, playerId);
  if (!prior) return null;
  await settle(client, prior.corporation_id);
  const current = await membership(client, playerId, true);
  if (current?.id !== prior.id) fail(409, 'MEMBERSHIP_CHANGED', 'Состав компании изменился. Обновите страницу.');
  return current;
}
async function cancelMemberTraining(client, member, message) {
  if (!waveEnabled) return;
  await client.query(`UPDATE wave1_training SET state=state || jsonb_build_object(
    'phase',CASE WHEN state->>'phase'='scanning' THEN 'unknown' ELSE 'known' END,
    'due',null,'accessUntil',null,'reserved',0,'member',null,'owner',null,'game',null,
    'version',(state->>'version')::int+1,'message',$3::text)
    WHERE corporation_id=$1 AND $2::text IN (state->>'owner',state->>'member')`,
    [member.corporation_id,member.id,message]);
}
const eventWriter = createEventWriter(records => persistEvents(pool, records));
const checkReadiness = createReadinessProbe(readinessPool);
function broadcast(playerIds, event, payload) {
  return sendBroadcast(playerIds, event, payload).catch(error => console.error('Event broadcast failed', error));
}
async function sendBroadcast(playerIds, event, payload) {
  const incident = payload?.incident || payload;
  if (event !== "incident" || (incident?.finished_at && incident.winner_role !== "ABORTED")) invalidateReferenceData();
  const records = [], packets = [], ids = [...new Set(playerIds.filter(Boolean))];
  let sequence = await sharedRequest('sequence', { count: ids.length });
  for (const id of ids) {
    const eventId = randomUUID(); const timestamp = new Date().toISOString();
    const envelope = { eventId, type: event, timestamp, serverSequence: sequence, payload };
    records.push({ event_id: eventId, player_id: id, event_type: event, payload: envelope });
    sequence++;
    const packet = `id: ${eventId}\nevent: ${event}\ndata: ${JSON.stringify(envelope)}\n\n`;
    packets.push({ playerId:id, packet });
  }
  await eventWriter.write(records);
  publish('packets', packets);
}
async function broadcastIncident(payload) {
  const incident = payload.incident || payload;
  await broadcast(await incidentAudience(pool, incident), "incident", payload);
}
async function corporationPlayerIds(client, corporationId) {
  if (!corporationId) return [];
  const { rows } = await client.query("SELECT player_id FROM corporation_memberships WHERE corporation_id=$1 AND status='ACTIVE'", [corporationId]);
  return rows.map((r) => r.player_id);
}

async function currentGameSession(client = pool, lock = false) {
  const { rows } = await client.query(`SELECT * FROM game_sessions ORDER BY created_at DESC LIMIT 1 ${lock === 'share' ? "FOR SHARE" : lock ? "FOR UPDATE" : ""}`);
  return rows[0] || null;
}

function sessionLimits(session) { return { ...DEFAULT_LIMITS, ...(session?.settings || {}) }; }

async function economyEntry(client, corporationId, playerId, type, amount, entityId, idempotencyKey, details = {}) {
  const balance = (await client.query("SELECT credits FROM corporations WHERE id=$1", [corporationId])).rows[0]?.credits;
  const inserted=await client.query(`INSERT INTO economy_transactions(id,corporation_id,actor_player_id,type,amount,balance_after,entity_id,idempotency_key,details)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT (idempotency_key) DO NOTHING RETURNING id`, [randomUUID(), corporationId, playerId, type, amount, balance, entityId, idempotencyKey, details]);
  if(!inserted.rowCount)fail(409,"IDEMPOTENT_REPLAY","Эта экономическая команда уже обработана; состояние можно безопасно обновить");
}

async function changeResources(client, ownerType, ownerId, resources = {}, direction = -1) {
  for (const [rawCode, rawQuantity] of Object.entries(resources || {})) {
    const code = String(rawCode).toUpperCase().replace(/[^A-Z0-9_]/g, "").slice(0, 40);
    const quantity = Math.max(0, Number(rawQuantity) || 0);
    if (!code || !quantity) continue;
    if (direction < 0) {
      const changed = (await client.query(`UPDATE resource_balances SET quantity=quantity-$4,updated_at=now()
        WHERE owner_type=$1 AND owner_id=$2 AND resource_code=$3 AND quantity>=$4 RETURNING quantity`, [ownerType, ownerId, code, quantity])).rows[0];
      if (!changed) fail(409, "NOT_ENOUGH_RESOURCES", `Недостаточно ресурса ${code}`);
    } else {
      await client.query(`INSERT INTO resource_balances(owner_type,owner_id,resource_code,quantity) VALUES($1,$2,$3,$4)
        ON CONFLICT(owner_type,owner_id,resource_code) DO UPDATE SET quantity=resource_balances.quantity+excluded.quantity,updated_at=now()`, [ownerType, ownerId, code, quantity]);
    }
  }
}

async function equippedEffects(client, playerId) {
  const [items,profile]=await Promise.all([client.query("SELECT metadata FROM player_items WHERE player_id=$1 AND item_kind='IMPLANT' AND status='EQUIPPED'",[playerId]),client.query("SELECT specialization FROM players WHERE id=$1",[playerId])]);
  const effects=items.rows.reduce((all,row)=>Object.assign(all,row.metadata?.effect||{}),{}),specialization=profile.rows[0]?.specialization;
  if(specialization==="ATTACKER")effects.attackTimeMultiplier=Math.min(Number(effects.attackTimeMultiplier||1),.95);
  if(specialization==="DEFENDER")effects.defenseTimeMultiplier=Math.min(Number(effects.defenseTimeMultiplier||1),.95);
  if(specialization==="ENGINEER")effects.traceReduction=Math.max(Number(effects.traceReduction||0),.05);
  return effects;
}

async function assignCorporateOperation(client, incident) {
  const modes=["TRAFFIC_INTERCEPT","FIREWALL_RULES","LOG_ANALYSIS","CONTROL_NODES","POWER_GRID"];
  const sides=[{corporationId:incident.attacker_corporation_id,role:"ATTACKER"},{corporationId:incident.defender_corporation_id,role:"DEFENDER"}];
  const assignments=[];
  for(const side of sides){if(!side.corporationId)continue;const members=(await client.query("SELECT player_id FROM corporation_memberships WHERE corporation_id=$1 AND status='ACTIVE' ORDER BY joined_at LIMIT 5",[side.corporationId])).rows;for(let index=0;index<members.length;index++){const row=(await client.query("INSERT INTO corporate_operation_assignments(incident_id,player_id,role,subgame_type) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING RETURNING *",[incident.id,members[index].player_id,side.role,modes[index%modes.length]])).rows[0];if(row)assignments.push(row);}}
  return assignments;
}

async function leaderboard(client = pool) {
  const { rows } = await client.query(`WITH member_stats AS (
      SELECT m.corporation_id,count(*)::int members,coalesce(sum(p.experience),0)::bigint total_experience
      FROM corporation_memberships m JOIN players p ON p.id=m.player_id WHERE m.status='ACTIVE' GROUP BY m.corporation_id
    ), node_stats AS (
      SELECT corporation_id,count(*)::int servers FROM nodes WHERE owner_type='PLAYER' AND status='AVAILABLE' GROUP BY corporation_id
    ), incident_stats AS (
      SELECT corporation_id,sum(attack_wins)::int attack_wins,sum(defense_wins)::int defense_wins FROM (
        ${incidentWinStatsSql}
      ) x GROUP BY corporation_id
    )
    SELECT c.id,c.name,c.level,c.credits,coalesce(m.members,0) members,coalesce(n.servers,0) servers,
      coalesce(m.total_experience,0) total_experience,coalesce(i.attack_wins,0) attack_wins,coalesce(i.defense_wins,0) defense_wins,
      (c.credits+c.level*1000+coalesce(m.total_experience,0)*5+(coalesce(i.attack_wins,0)+coalesce(i.defense_wins,0))*300)::numeric score
    FROM corporations c LEFT JOIN member_stats m ON m.corporation_id=c.id LEFT JOIN node_stats n ON n.corporation_id=c.id LEFT JOIN incident_stats i ON i.corporation_id=c.id
    WHERE c.status='ACTIVE' AND c.corporation_type='PLAYER' ORDER BY score DESC,c.created_at ASC LIMIT 100`);
  return rows.map((row, index) => ({ ...row, rank: index + 1, credits: walletValue(row.credits), total_experience: Number(row.total_experience), score: walletValue(row.score) }));
}

async function recordAction(client, incidentId, playerId, role, command, payload, result) {
  await client.query("INSERT INTO incident_actions(incident_id,player_id,actor_role,command,payload,result) VALUES($1,$2,$3,$4,$5,$6)", [incidentId, playerId, role, command, payload, result]);
}
async function state(player, compact = false) {
  const m = await membership(pool, player.id);
  const wave = waveEnabled && m ? await tx(c=>settle(c,m.corporation_id,{actorId:player.id})) : null;
  if (wave) m.credits=wave.credits;
  const corpId = m?.corporation_id;
  const [members, nodes, incidents, rewards, invites, watchlist, transactions, resources, items, requests, gameSession, assignments, corporateRequests, proposals, ownApprovals] = await Promise.all([
    corpId ? pool.query(`SELECT p.id,p.display_name,p.experience,m.role,m.joined_at,m.accountant,m.hack_credit_pct,m.hack_data_pct,m.purchase_pay,m.upgrade_pay,m.payroll_version,
      EXISTS(SELECT 1 FROM player_sessions s WHERE s.player_id=p.id AND s.revoked_at IS NULL AND s.expires_at>now() AND s.last_seen_at>now()-interval '2 minutes') online
      FROM corporation_memberships m JOIN players p ON p.id=m.player_id WHERE m.corporation_id=$1 AND m.status='ACTIVE' ORDER BY m.joined_at`, [corpId]) : { rows: [] },
    waveEnabled ? gatewayMap(pool,corpId) : topologyCache.get(corpId || "public", () => pool.query(`WITH discovered AS MATERIALIZED (
        SELECT node_id FROM node_discoveries WHERE corporation_id=$1
      ), unlocked AS MATERIALIZED (
        SELECT child.parent_node_id FROM nodes child JOIN discovered d ON d.node_id=child.id
      ), gateways AS MATERIALIZED (
        SELECT DISTINCT parent_node_id FROM nodes WHERE status='AVAILABLE' AND visibility='BEHIND_GATEWAY'
      ) SELECT n.*,c.name corporation_name,
        (n.corporation_id=$1) own_node,
        (n.visibility='BEHIND_GATEWAY' AND n.id IN (SELECT node_id FROM discovered)) discovered,
        (n.is_gateway AND n.id IN (SELECT parent_node_id FROM gateways WHERE parent_node_id IS NOT NULL)) has_hidden_segment,
        (n.corporation_id=$1 OR n.id IN (SELECT parent_node_id FROM unlocked WHERE parent_node_id IS NOT NULL)) segment_unlocked
      FROM nodes n LEFT JOIN corporations c ON c.id=n.corporation_id
      WHERE (n.status='AVAILABLE' AND (n.visibility='PUBLIC' OR n.is_gateway OR n.corporation_id=$1
        OR n.id IN (SELECT node_id FROM discovered)))
        OR (n.corporation_id=$1 AND n.status='ARCHIVED')
      ORDER BY n.owner_type DESC,n.is_gateway DESC,n.difficulty,n.name`, [corpId || null])),
    corpId ? pool.query(incidentHistorySql(compact), [corpId]) : { rows: [] },
    pool.query("SELECT * FROM rewards WHERE player_id=$1 ORDER BY issued_at DESC LIMIT 100", [player.id]),
    pool.query(`SELECT v.*,c.name corporation_name,p.display_name invited_by_name FROM corporation_invitations v JOIN corporations c ON c.id=v.corporation_id JOIN players p ON p.id=v.invited_by_player_id WHERE v.target_player_id=$1 AND v.status='PENDING' AND v.expires_at>now()`, [player.id]),
    corpId ? pool.query("SELECT * FROM watchlist_entries WHERE corporation_id=$1 AND (expires_at IS NULL OR expires_at>now()) ORDER BY created_at DESC", [corpId]) : { rows: [] },
    corpId ? pool.query("SELECT * FROM economy_transactions WHERE corporation_id=$1 ORDER BY created_at DESC LIMIT 100", [corpId]) : { rows: [] },
    pool.query("SELECT owner_type,resource_code,quantity FROM resource_balances WHERE (owner_type='PLAYER' AND owner_id=$1) OR ($2::uuid IS NOT NULL AND owner_type='CORPORATION' AND owner_id=$2) ORDER BY owner_type,resource_code", [player.id, corpId || null]),
    pool.query("SELECT * FROM player_items WHERE player_id=$1 ORDER BY created_at DESC", [player.id]),
    pool.query("SELECT * FROM approval_requests WHERE player_id=$1 ORDER BY created_at DESC LIMIT 50", [player.id]),
    currentGameSession(),
    pool.query("SELECT a.* FROM corporate_operation_assignments a JOIN incidents i ON i.id=a.incident_id WHERE a.player_id=$1 AND i.finished_at IS NULL",[player.id]),
    corpId&&["OWNER","OFFICER"].includes(m?.role)?pool.query("SELECT r.*,p.display_name FROM approval_requests r JOIN players p ON p.id=r.player_id WHERE r.corporation_id=$1 AND r.status='PENDING_CORPORATE' ORDER BY r.created_at",[corpId]):{rows:[]},
    corpId?pool.query("SELECT q.*,p.display_name,n.name target_node_name FROM corporation_proposals q JOIN players p ON p.id=q.proposed_by_player_id LEFT JOIN nodes n ON n.id=q.target_node_id WHERE q.corporation_id=$1 ORDER BY q.created_at DESC LIMIT 50",[corpId]):{rows:[]},
    waveEnabled?memoryApprovals(pool,player.id,'player'):[]
  ]);
  return {...(waveEnabled?{memoryApproval:ownApprovals[0]??null}:{}), ...(wave ? {wave} : {}), player: { id: player.id, displayName: player.display_name, experience: player.experience, personalCredits: walletValue(player.personal_credits || 0), cyberCapacity: player.cyber_capacity, specialization: player.specialization }, corporation: m ? { id: corpId, membershipId:m.id, name: m.corporation_name, role: m.role, credits: walletValue(m.credits), level: m.level, memberLimit: m.member_limit, serverSlotLimit: m.server_slot_limit, members: members.rows, transactions: transactions.rows, approvalRequests:corporateRequests.rows,proposals:proposals.rows } : null, nodes: nodes.rows, incidents: incidents.rows, rewards: rewards.rows, invitations: invites.rows, watchlist: watchlist.rows, resources: resources.rows, items: items.rows, approvalRequests: requests.rows, corporateAssignments:assignments.rows, itemCatalog: ITEM_CATALOG, gameSession, serverTime: new Date().toISOString() };
}

async function revealGatewaySegment(client, incident) {
  const gateway = (await client.query("SELECT id,name,is_gateway FROM nodes WHERE id=$1", [incident.target_node_id])).rows[0];
  if (!segmentShouldReveal(gateway, "ATTACKER") || !incident.attacker_corporation_id) return [];
  const { rows } = await client.query(`WITH RECURSIVE segment AS (
      SELECT n.id FROM nodes n
      WHERE n.parent_node_id=$3 AND n.status='AVAILABLE' AND n.visibility='BEHIND_GATEWAY'
      UNION ALL
      SELECT child.id FROM nodes child JOIN segment parent ON child.parent_node_id=parent.id
      WHERE child.status='AVAILABLE' AND child.visibility='BEHIND_GATEWAY'
    ), revealed AS (
      INSERT INTO node_discoveries(corporation_id,node_id,source_incident_id)
      SELECT $1,segment.id,$2 FROM segment
      ON CONFLICT (corporation_id,node_id) DO NOTHING
      RETURNING node_id
    ) SELECT n.id,n.name,n.server_type,n.difficulty FROM revealed r JOIN nodes n ON n.id=r.node_id ORDER BY n.difficulty,n.name`,
    [incident.attacker_corporation_id, incident.id, gateway.id]);
  if (rows.length) await audit(client, incident.attacker_id, "NETWORK_SEGMENT_DISCOVERED", "node", gateway.id, { corporationId: incident.attacker_corporation_id, nodes: rows.map((row) => row.id) });
  return rows;
}

async function finishIncident(client, incident, winnerRole, winnerPlayerId = null) {
  const locked = (await client.query("SELECT * FROM incidents WHERE id=$1 FOR UPDATE", [incident.id])).rows[0];
  if (!locked || locked.finished_at) return null;
  const difficulty = locked.difficulty_snapshot;
  await client.query("UPDATE incidents SET state=$2,winner_role=$3,finished_at=now(),expires_at=NULL WHERE id=$1", [locked.id, winnerRole === "ATTACKER" ? "ATTACK_SUCCESS" : "DEFENSE_SUCCESS", winnerRole]);
  if (winnerRole === "SYSTEM" || !winnerPlayerId) {
    await audit(client, "system-ai", "INCIDENT_FINISHED", "incident", locked.id, { winnerRole: "SYSTEM" });
    return null;
  }
  const loot = locked.reward_snapshot || {};
  const corporationId = winnerRole === "ATTACKER" ? locked.attacker_corporation_id : locked.defender_corporation_id;
  // Serialize wins for the attacking corporation before counting its repeat rewards.
  if (winnerRole === "ATTACKER" && corporationId) {
    await client.query("SELECT id FROM corporations WHERE id=$1 FOR UPDATE", [corporationId]);
  }
  const recentWins = Number((await client.query(`SELECT count(*) FROM incidents WHERE id<>$1 AND target_node_id=$2 AND attacker_corporation_id=$3 AND coalesce(defender_corporation_id,'00000000-0000-0000-0000-000000000000'::uuid)=coalesce($4::uuid,'00000000-0000-0000-0000-000000000000'::uuid) AND winner_role=$5 AND finished_at>now()-interval '15 minutes'`, [locked.id,locked.target_node_id,locked.attacker_corporation_id,locked.defender_corporation_id,winnerRole])).rows[0].count);
  const performance = winnerRole === "ATTACKER" ? 0.75 + Math.min(0.5, Number(locked.attack_progress||0)/200) : 0.75 + Math.min(0.5, Number(locked.defense_progress||0)/200);
  const threat = winnerRole === "DEFENDER" ? Math.max(0.75,Math.min(1.5,Number(loot.sourceThreat||difficulty)/4)) : 1;
  const calculated=calculateReward({baseCredits:winnerRole === "ATTACKER" ? integer(loot.credits ?? difficulty*250,"reward credits",0,1000000) : difficulty*180,baseExperience:winnerRole === "ATTACKER" ? integer(loot.experience ?? difficulty*40,"reward experience",0,100000) : difficulty*40,difficulty,performance,threat,antiFarm:antiFarmMultiplier(recentWins)});
  const levelReward = winnerRole === "ATTACKER" && loot.hackLevel != null
    ? hackPayout(loot.hackLevel, antiFarmMultiplier(recentWins))
    : null;
  const baseCredits = levelReward?.credits ?? calculated.credits;
  const basePersonal = levelReward?.personalCredits ?? Math.round(baseCredits * 0.2);
  const payroll = winnerRole === 'ATTACKER' && corporationId ? await activePayroll(client,corporationId,winnerPlayerId) : null;
  const {credits,personalCredits} = payroll?.managed
    ? splitHackCredits({credits:baseCredits,personalCredits:basePersonal},payroll.member?.hack_credit_pct ?? 0)
    : {credits:baseCredits,personalCredits:basePersonal};
  const experience = calculated.experience;
  const breakdown = levelReward ? {
    rule: 'hack-level-v1', targetLevel: loot.hackLevel,
    baseCredits: loot.hackLevel * 250, antiFarmMultiplier: antiFarmMultiplier(recentWins),
    credits, personalCredits
  } : calculated.breakdown;
  const type = winnerRole === "ATTACKER" ? String(loot.rewardType || "GAME_REWARD").slice(0, 32) : "DEFENSE_BOUNTY";
  const status = winnerRole === "ATTACKER" && loot.terminalRequired ? "READY_FOR_PICKUP" : "CREDITED";
  let intel = {};
  if (winnerRole === "DEFENDER") {
    const attacker = (await client.query("SELECT id,display_name FROM players WHERE id=$1", [locked.attacker_id])).rows[0];
    const attackerEffects=await equippedEffects(client,locked.attacker_id),traceReduction=Math.max(0,Math.min(.75,Number(attackerEffects.traceReduction||0))),traceQuality=Math.max(1,Math.round(difficulty*(1-traceReduction)));
    const signature=hash(`trace:${locked.attacker_id}`).slice(0,16).toUpperCase();
    intel = {quality:traceQuality,signature,attackerHint:`${attacker.display_name.slice(0,2)}***`,corporationHint:String(locked.attacker_corporation_id).slice(0,8),levelRange:`${Math.max(1,difficulty-1)}–${Math.min(5,difficulty+1)}`,traceReduction,...(traceQuality>=4?{attackerId:attacker.id,attackerName:attacker.display_name}:{})};
  }
  await client.query("UPDATE players SET experience=experience+$2,personal_credits=personal_credits+$3 WHERE id=$1", [winnerPlayerId, experience,personalCredits]);
  if (corporationId) {
    const balance = (await client.query("UPDATE corporations SET credits=credits+$2 WHERE id=$1 RETURNING credits", [corporationId, credits])).rows[0].credits;
    await client.query(`INSERT INTO economy_transactions(id,corporation_id,actor_player_id,type,amount,balance_after,entity_id,idempotency_key)
      VALUES($1,$2,$3,'INCIDENT_REWARD',$4,$5,$6,$7)`, [randomUUID(), corporationId, winnerPlayerId, credits, balance, locked.id, `incident:${locked.id}:${winnerRole}`]);
  }
  const discoveredNodes = winnerRole === "ATTACKER" ? await revealGatewaySegment(client, locked) : [];
  if(winnerRole==="ATTACKER"){const target=(await client.query("SELECT owner_type,spawn_mode,cooldown_seconds,global_stock FROM nodes WHERE id=$1 FOR UPDATE",[locked.target_node_id])).rows[0];if(target?.owner_type==="SYSTEM"&&target.spawn_mode!=="INSTANCED_PER_PLAYER"){const nextStock=target.global_stock===null?null:Math.max(0,Number(target.global_stock)-1);await client.query("UPDATE nodes SET global_stock=$2,status=CASE WHEN $2::int=0 THEN 'DEPLETED' ELSE status END,available_at=CASE WHEN $3::int>0 THEN now()+($3::text||' seconds')::interval ELSE NULL END WHERE id=$1",[locked.target_node_id,nextStock,Number(target.cooldown_seconds||0)]);}}
  const dataCode = ["INTELLIGENCE","CLASSIFIED_DATA","RESEARCH_DATA","ARCHIVE_DATA"].includes(type) ? type : null;
  const resourceDistribution = winnerRole === "ATTACKER" && Array.isArray(loot.components)
    ? await awardComponents(client,corporationId,winnerPlayerId,loot.components,payroll,dataCode) : {};
  const reward = (await client.query(`INSERT INTO rewards(id,incident_id,player_id,corporation_id,winner_role,credits,experience,type,status,metadata)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING *`, [randomUUID(), locked.id, winnerPlayerId, corporationId, winnerRole, credits, experience, type, status, { intel, loot: winnerRole === "ATTACKER" ? loot : undefined, discoveredNodes,personalCredits, resourceDistribution, payrollVersion:payroll?.member?.payroll_version, breakdown }])).rows[0];
  await audit(client, winnerPlayerId, "INCIDENT_FINISHED", "incident", locked.id, { winnerRole, rewardId: reward.id });
  return reward;
}

async function api(req, res, url) {
  const method = req.method;
  const path = url.pathname;
  res.invalidateReferenceData = method !== "GET" && !/^\/api\/v1\/(?:auth\/|events-ticket$|session\/|incidents(?:\/|$)|cli$)/.test(path);
  if (path === '/api/v1/operator/runtime' && method === 'GET') {
    operator(req);
    return json(res, 200, { workerPid:process.pid, clustered:process.env.HVD_CLUSTER_WORKER==='1', sweepLeader, pool:{total:pool.totalCount,idle:pool.idleCount,waiting:pool.waitingCount}, sseConnections:await sharedRequest('connections') });
  }
  if (path === "/api/v1/health" && method === "GET") return json(res, 200, { status: "ok", wave1: waveEnabled, version: "1.11.0", build: "20261203-uuid-1" });
  if (path === "/api/v1/ready" && method === "GET") { const ready = await checkReadiness(); return json(res, ready ? 200 : 503, { status: ready ? "ready" : "not_ready" }); }

  if (waveEnabled && method === 'POST' && path === '/api/v1/operator/wave1/companies') {
    operator(req);
    const data=await body(req);
    const result=await tx(c=>createCompany(c,uuid(data.idempotencyKey,'idempotencyKey'),text(data.name,'name',64),fail));
    return json(res,201,result);
  }
  if (waveEnabled && method === 'POST' && path === '/api/v1/operator/wave1/invitations') {
    operator(req);
    const data=await body(req);
    return json(res,201,await tx(c=>issueInvitation(c,uuid(data.corporationId,'corporationId'),username(data.username),data.role,hash,fail,data.netrunner)));
  }
  if(waveEnabled && path==='/api/v1/operator/wave1/leadership') {
    operator(req);
    if(method==='GET') {
      const {rows}=await pool.query(`SELECT w.corporation_id AS "corporationId",c.name,
        jsonb_agg(jsonb_build_object('playerId',p.id,'name',p.display_name) ORDER BY m.joined_at,m.id) AS members
        FROM wave1_companies w JOIN corporations c ON c.id=w.corporation_id
        JOIN corporation_memberships m ON m.corporation_id=c.id AND m.status='ACTIVE' JOIN players p ON p.id=m.player_id
        GROUP BY w.corporation_id,c.name HAVING count(*)>1 AND NOT bool_or(m.role='OWNER' OR m.accountant)
        ORDER BY c.name,w.corporation_id`);
      return json(res,200,rows);
    }
    if(method==='POST') {
      const data=await body(req), corpId=uuid(data.corporationId,'corporationId'), playerId=uuid(data.playerId,'playerId');
      if(!['OWNER','ACCOUNTANT'].includes(data.role)) fail(400,'INVALID_ROLE','Выберите директора или бухгалтера');
      await tx(async c=>{
        if(!await settle(c,corpId)) fail(404,'COMPANY_NOT_FOUND','Компания не найдена');
        const target=await waveMember(c,corpId,playerId);
        if(!target) fail(404,'MEMBER_NOT_FOUND','Участник не найден');
        if(data.role==='OWNER'?target.role==='OWNER':target.accountant) return;
        if(target.size<2 || target.permanent_finance) fail(409,'APPOINTMENT_UNAVAILABLE','Первичное назначение доступно группе без директора и бухгалтера');
        if(data.role==='OWNER') await c.query("UPDATE corporation_memberships SET role='OWNER' WHERE id=$1",[target.id]);
        else await c.query('UPDATE corporation_memberships SET accountant=true,payroll_version=payroll_version+1 WHERE id=$1',[target.id]);
        await audit(c,'operator','WAVE1_LEADERSHIP_APPOINTED','corporation',corpId,{playerId,role:data.role});
      });
      broadcast(await corporationPlayerIds(pool,corpId),'corporation',{action:'leadership_appointed'});
      return json(res,200,{ok:true});
    }
  }
  if (waveEnabled && method==='POST' && path==='/api/v1/operator/wave1/netrunner') {
    operator(req);
    const data=await body(req);
    const playerId=uuid(data.playerId,'playerId'), corpId=uuid(data.corporationId,'corporationId');
    if(typeof data.allowed!=='boolean') fail(400,'INVALID_PERMISSION','Укажите допуск игрока');
    await tx(async c=>{
      await settle(c,corpId);
      const change=await c.query("UPDATE corporation_memberships SET netrunner=$3 WHERE player_id=$1 AND corporation_id=$2 AND status='ACTIVE' RETURNING id,corporation_id",[playerId,corpId,data.allowed]);
      if(!change.rowCount) fail(404,'MEMBERSHIP_NOT_FOUND','Членство не найдено');
      if(!data.allowed) await cancelMemberTraining(c,change.rows[0],'Допуск отозван.');
    });
    return json(res,200,{ok:true});
  }
  const waveGatewayScan = waveEnabled && path==='/api/v1/incidents' && method==='POST';
  const waveRosterCommand = (method === 'POST' && (path === '/api/v1/corporations/me/leave' ||
    path === '/api/v1/corporations/invitations' || /^\/api\/v1\/corporations\/invitations\/[a-f0-9-]{36}\/(accept|decline|cancel)$/i.test(path))) ||
    (method === 'PATCH' && (/^\/api\/v1\/corporations\/members\/[a-f0-9-]{36}\/payroll$/i.test(path) ||
      /^\/api\/v1\/corporations\/me\/members\/[a-f0-9-]{36}$/i.test(path)));
  if (waveEnabled && !waveGatewayScan && !waveRosterCommand && method!=='GET' && !path.startsWith('/api/v1/auth/') && !['/api/v1/cli','/api/v1/events-ticket','/api/v1/session/presence','/api/v1/wave1/storage-mode','/api/v1/wave1/training','/api/v1/wave1/support','/api/v1/wave1/replacement-storage','/api/v1/wave1/storage-upgrade','/api/v1/wave1/equipment-upgrade','/api/v1/wave1/sales','/api/v1/wave1/bids','/api/v1/wave1/recovery','/api/v1/wave1/personal-data'].includes(path))
    fail(409,'WAVE1_DEMO','Эта операция появится на следующем этапе первой волны');
  if (path === "/api/v1/auth/register" && method === "POST") {
    await limit(req, "register", 5, 60 * 60 * 1000); const data = await body(req); const session = await currentGameSession(); if (session && !session.registration_open) fail(403, "REGISTRATION_CLOSED", "Регистрация закрыта организатором"); const login = username(data.username); const secret = data.password; const displayName = text(data.displayName, "displayName"); const credentials = await makePassword(secret); const recovery = makeRecoveryCode();
    try {
      const result = await tx(async (c) => { const player = (await c.query("INSERT INTO players(id,username,password_hash,password_salt,password_recovery_hash,password_recovery_issued_at,display_name) VALUES($1,$2,$3,$4,$5,now(),$6) RETURNING id,username,display_name,experience", [randomUUID(), login, credentials.hash, credentials.salt, recovery.hash, displayName])).rows[0];
        if (waveEnabled) await admit(c,data.invitationToken,login,player.id,hash,fail);
        const playerSession = await createPlayerSession(c, player.id, data.clientPlatform || "web-register", data.clientDeviceId); await audit(c, player.id, "PLAYER_REGISTERED", "player", player.id, { username: login }); return { ...playerSession, player, recoveryCode: recovery.code }; });
      return json(res, 201, result);
    } catch (error) { if (error.code === "23505") fail(409, "USERNAME_TAKEN", "Этот логин уже используется"); throw error; }
  }
  if (path === "/api/v1/auth/login" && method === "POST") {
    const data = await body(req); const login = username(data.username);
    const admission = await sharedRequest('login-begin',{address:clientAddress(req),login});
    if (!admission.allowed) throw loginRateLimitError(admission.retryAfter);
    let found;
    try {
      const secret = password(data.password);
      found = (await pool.query("SELECT id,username,password_hash,password_salt,password_recovery_hash,display_name,experience,status FROM players WHERE lower(username)=lower($1)", [login])).rows[0];
      const valid = await passwordMatches(secret, found?.password_salt, found?.password_hash);
      if (!found || !valid || found.status !== "ACTIVE") fail(401,"INVALID_CREDENTIALS","Неверный логин или пароль");
    } catch(error) {
      await sharedRequest('login-finish',{...admission,outcome:[400,401].includes(error.status)?'failure':'error'});
      throw error;
    }
    await sharedRequest('login-finish',{...admission,outcome:'success'});
    const result = await tx(async (c) => { let recovery; if (!found.password_recovery_hash) { recovery = makeRecoveryCode(); await c.query("UPDATE players SET password_recovery_hash=$2,password_recovery_issued_at=now() WHERE id=$1", [found.id, recovery.hash]); } const playerSession = await createPlayerSession(c, found.id, data.clientPlatform || "web-login", data.clientDeviceId); await audit(c, found.id, "PLAYER_LOGIN", "session", null, { clientPlatform: data.clientPlatform || "web-login", clientDeviceId: String(data.clientDeviceId || "browser").slice(0,64) }); return { ...playerSession, player: { id: found.id, username: found.username, display_name: found.display_name, experience: found.experience }, ...(recovery ? { recoveryCode: recovery.code } : {}) }; });
    return json(res, 200, result);
  }
  if (path === "/api/v1/auth/password/reset" && method === "POST") {
    await limit(req, "password-reset", 5, 15 * 60 * 1000); const data = await body(req); const login = username(data.username); const suppliedCode = recoveryCode(data.recoveryCode); const credentials = await makePassword(data.newPassword); const found = (await pool.query("SELECT id,password_recovery_hash,status FROM players WHERE lower(username)=lower($1)", [login])).rows[0];
    if (!found || found.status !== "ACTIVE" || !safeEqual(hash(suppliedCode), found.password_recovery_hash)) fail(401, "RECOVERY_FAILED", "Неверный логин или код восстановления");
    const nextRecovery = makeRecoveryCode(); await tx(async (c) => { await c.query("UPDATE players SET password_hash=$2,password_salt=$3,password_recovery_hash=$4,password_recovery_issued_at=now() WHERE id=$1", [found.id, credentials.hash, credentials.salt, nextRecovery.hash]); await c.query("UPDATE player_sessions SET revoked_at=now() WHERE player_id=$1 AND revoked_at IS NULL", [found.id]); await audit(c, found.id, "PASSWORD_RECOVERED", "player", found.id); });
    return json(res, 200, { ok: true, recoveryCode: nextRecovery.code });
  }

  if (path === "/api/v1/operator/status" && method === "GET") { operator(req); const counts = (await pool.query("SELECT (SELECT count(*) FROM players) players,(SELECT count(*) FROM corporations WHERE corporation_type='PLAYER') corporations,(SELECT count(*) FROM corporations WHERE corporation_type='SYSTEM') system_corporations,(SELECT count(*) FROM nodes WHERE owner_type='SYSTEM' AND corporation_id IS NOT NULL AND status='AVAILABLE') system_corporation_nodes,(SELECT count(*) FROM incidents WHERE finished_at IS NULL) active_incidents,(SELECT count(*) FROM rewards WHERE status IN ('READY_FOR_TERMINAL','READY_FOR_PICKUP')) pending_rewards")).rows[0]; return json(res, 200, { ...counts, gameSession: await currentGameSession() }); }
  if (path === "/api/v1/operator/game-session" && method === "GET") { operator(req); return json(res, 200, await currentGameSession()); }
  if (path === "/api/v1/operator/game-session" && method === "PATCH") { operator(req); const data = await body(req); const allowed = ["DRAFT","REGISTRATION","RUNNING","PAUSED","FINISHED"]; const result = await tx(async (c) => { const current = await currentGameSession(c, true); const status = String(data.status || current.status).toUpperCase(); if (!allowed.includes(status)) fail(400, "INVALID_SESSION_STATUS", "Недопустимый статус игровой сессии"); const settings = { ...sessionLimits(current), ...(data.settings || {}) }; for (const [key, value] of Object.entries(settings)) if (!Number.isInteger(Number(value)) || Number(value) < 1 || Number(value) > 1000) fail(400, "INVALID_SESSION_LIMIT", `Некорректный лимит ${key}`); const updated = (await c.query(`UPDATE game_sessions SET name=$2,status=$3,registration_open=$4,purchases_open=$5,settings=$6,started_at=CASE WHEN $3='RUNNING' THEN coalesce(started_at,now()) ELSE started_at END,finished_at=CASE WHEN $3='FINISHED' THEN now() ELSE NULL END,updated_at=now() WHERE id=$1 RETURNING *`, [current.id, String(data.name || current.name).slice(0,96), status, data.registrationOpen ?? current.registration_open,data.purchasesOpen??current.purchases_open,settings])).rows[0]; await audit(c, data.operatorId || "operator", "GAME_SESSION_UPDATED", "game_session", current.id, { status, registrationOpen: updated.registration_open,purchasesOpen:updated.purchases_open,settings }); return updated; }); broadcast((await pool.query("SELECT id FROM players WHERE status='ACTIVE'")).rows.map((x)=>x.id), "game-session", result); return json(res, 200, result); }
  if (path === "/api/v1/operator/game-session/emergency-stop" && method === "POST") { operator(req); const data = await body(req); const result = await tx(async (c) => { const session = await currentGameSession(c, true); const cancelled = (await c.query("UPDATE incidents SET state='CANCELLED_BY_OPERATOR',winner_role='ABORTED',finished_at=now(),expires_at=NULL WHERE finished_at IS NULL RETURNING id,attacker_id,defender_id")).rows; const updated = (await c.query("UPDATE game_sessions SET status='PAUSED',registration_open=false,purchases_open=false,updated_at=now() WHERE id=$1 RETURNING *", [session.id])).rows[0]; await audit(c, data.operatorId || "operator", "EMERGENCY_STOP", "game_session", session.id, { reason: String(data.reason || "Аварийная остановка").slice(0,500), cancelledIncidents: cancelled.length }); return { session: updated, cancelledIncidents: cancelled.length }; }); broadcast((await pool.query("SELECT id FROM players WHERE status='ACTIVE'")).rows.map((x)=>x.id), "emergency-stop", result); return json(res, 200, result); }
  if (path === "/api/v1/operator/preflight" && method === "GET") { operator(req); const checks = []; try { await pool.query("SELECT 1"); checks.push({ code: "DATABASE", ok: true }); } catch (error) { checks.push({ code: "DATABASE", ok: false, message: error.message }); } const duplicateRewards = Number((await pool.query("SELECT count(*) FROM (SELECT incident_id,player_id,count(*) FROM rewards GROUP BY incident_id,player_id HAVING count(*)>1) x")).rows[0].count); checks.push({ code: "REWARD_INTEGRITY", ok: duplicateRewards === 0, duplicates: duplicateRewards }); checks.push({ code: "SSE", ok: true, connections: await sharedRequest('connections') }); checks.push({ code: "SYSTEM_CONTENT", ok: Number((await pool.query("SELECT count(*) FROM nodes WHERE owner_type='SYSTEM' AND status='AVAILABLE'")).rows[0].count) > 0 }); return json(res, 200, { ok: checks.every((x)=>x.ok), checks, checkedAt: new Date().toISOString() }); }
  if (path === "/api/v1/operator/export" && method === "GET") { operator(req); const kind = String(url.searchParams.get("kind") || "players"); const queries = { players: "SELECT id,username,display_name,experience,status,created_at FROM players ORDER BY created_at", incidents: "SELECT * FROM incidents ORDER BY created_at", rewards: "SELECT * FROM rewards ORDER BY issued_at", audit: "SELECT * FROM audit_log ORDER BY id" }; if (!queries[kind]) fail(400, "INVALID_EXPORT", "Допустимо players, incidents, rewards или audit"); const rows = (await pool.query(queries[kind])).rows; if (url.searchParams.get("format") !== "csv") return json(res, 200, { kind, exportedAt: new Date().toISOString(), rows }); const columns = rows.length ? Object.keys(rows[0]) : []; const esc = (value) => `"${String(typeof value === "object" && value !== null ? JSON.stringify(value) : value ?? "").replaceAll('"','""')}"`; return raw(res, 200, "text/csv; charset=utf-8", `\uFEFF${columns.map(esc).join(",")}\n${rows.map((row)=>columns.map((key)=>esc(row[key])).join(",")).join("\n")}`); }
  if (path === "/api/v1/operator/players" && method === "GET") { operator(req); const { rows } = await pool.query(`SELECT p.id,p.username,p.display_name,p.experience,p.status,p.created_at,c.id corporation_id,c.name corporation_name,m.role,m.joined_at,t.serial_hint,
      (SELECT count(*)::int FROM incidents i WHERE i.attacker_id=p.id) attacks_started,
      (SELECT count(*)::int FROM incidents i WHERE i.attacker_id=p.id AND i.winner_role='ATTACKER') attack_wins,
      (SELECT count(*)::int FROM incidents i WHERE i.defender_id=p.id AND i.winner_role='DEFENDER') defense_wins,
      (SELECT max(s.last_seen_at) FROM player_sessions s WHERE s.player_id=p.id) last_seen_at,
      EXISTS(SELECT 1 FROM player_sessions s WHERE s.player_id=p.id AND s.revoked_at IS NULL AND s.expires_at>now() AND s.last_seen_at>now()-interval '2 minutes') online
      FROM players p LEFT JOIN corporation_memberships m ON m.player_id=p.id AND m.status='ACTIVE' LEFT JOIN corporations c ON c.id=m.corporation_id LEFT JOIN token_bindings t ON t.player_id=p.id AND t.status='ACTIVE' ORDER BY p.created_at DESC`); return json(res, 200, rows); }
  if (path === "/api/v1/operator/players" && method === "POST") { operator(req); const data = await body(req); const id = randomUUID(); const displayName = text(data.displayName, "displayName"); const login = username(data.username); const credentials = await makePassword(data.password); try { const row = await tx(async (c) => { const created = (await c.query("INSERT INTO players(id,username,password_hash,password_salt,display_name) VALUES($1,$2,$3,$4,$5) RETURNING id,username,display_name,experience,status,created_at", [id, login, credentials.hash, credentials.salt, displayName])).rows[0]; await audit(c, "operator", "PLAYER_CREATED", "player", id, { username: login }); return created; }); return json(res, 201, row); } catch (error) { if (error.code === "23505") fail(409, "USERNAME_TAKEN", "Этот логин уже используется"); throw error; } }
  let participantMatch = path.match(/^\/api\/v1\/operator\/players\/([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})$/);
  if (participantMatch && method === "GET") { operator(req); const playerInfo = (await pool.query(`SELECT p.id,p.username,p.display_name,p.experience,p.personal_credits,p.cyber_capacity,p.specialization,p.status,p.created_at,c.id corporation_id,c.name corporation_name,m.role,m.joined_at,t.serial_hint,
      (SELECT count(*)::int FROM incidents i WHERE i.attacker_id=p.id) attacks_started,
      (SELECT count(*)::int FROM incidents i WHERE i.attacker_id=p.id AND i.winner_role='ATTACKER') attack_wins,
      (SELECT count(*)::int FROM incidents i WHERE i.defender_id=p.id AND i.winner_role='DEFENDER') defense_wins,
      (SELECT max(s.last_seen_at) FROM player_sessions s WHERE s.player_id=p.id) last_seen_at,
      EXISTS(SELECT 1 FROM player_sessions s WHERE s.player_id=p.id AND s.revoked_at IS NULL AND s.expires_at>now() AND s.last_seen_at>now()-interval '2 minutes') online
      FROM players p LEFT JOIN corporation_memberships m ON m.player_id=p.id AND m.status='ACTIVE' LEFT JOIN corporations c ON c.id=m.corporation_id LEFT JOIN token_bindings t ON t.player_id=p.id AND t.status='ACTIVE' WHERE p.id=$1`, [participantMatch[1]])).rows[0]; if (!playerInfo) fail(404, "PLAYER_NOT_FOUND", "Игрок не найден"); const [incidents, rewards] = await Promise.all([pool.query(`SELECT i.id,i.state,i.winner_role,i.created_at,i.finished_at,n.name target_name,n.server_type FROM incidents i JOIN nodes n ON n.id=i.target_node_id WHERE i.attacker_id=$1 OR i.defender_id=$1 ORDER BY i.created_at DESC LIMIT 20`, [playerInfo.id]), pool.query("SELECT id,type,status,credits,experience,metadata,issued_at,redeemed_at,terminal_id,operator_id FROM rewards WHERE player_id=$1 ORDER BY issued_at DESC LIMIT 20", [playerInfo.id])]); return json(res, 200, { player: playerInfo, recentIncidents: incidents.rows, recentRewards: rewards.rows }); }
  let playerCredentialsMatch = path.match(/^\/api\/v1\/operator\/players\/([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})\/credentials$/);
  if (playerCredentialsMatch && method === "PATCH") { operator(req); const data = await body(req); const login = username(data.username); const credentials = await makePassword(data.password); try { const row = await tx(async (c) => { const updated = (await c.query("UPDATE players SET username=$2,password_hash=$3,password_salt=$4,password_recovery_hash=NULL,password_recovery_issued_at=NULL WHERE id=$1 RETURNING id,username,display_name,status", [playerCredentialsMatch[1], login, credentials.hash, credentials.salt])).rows[0]; if (!updated) fail(404, "PLAYER_NOT_FOUND", "Игрок не найден"); await c.query("UPDATE player_sessions SET revoked_at=now() WHERE player_id=$1 AND revoked_at IS NULL", [updated.id]); await audit(c, "operator", "PLAYER_CREDENTIALS_RESET", "player", updated.id, { username: login }); return updated; }); return json(res, 200, row); } catch (error) { if (error.code === "23505") fail(409, "USERNAME_TAKEN", "Этот логин уже используется"); throw error; } }
  if(path==="/api/v1/operator/corporations"&&method==="GET"){operator(req);return json(res,200,(await pool.query("SELECT id,name,status,level,credits,member_limit,server_slot_limit FROM corporations WHERE corporation_type='PLAYER' ORDER BY name")).rows);}
  if(path==="/api/v1/operator/corporations/membership"&&method==="POST"){operator(req);const data=await body(req);const result=await tx(async(c)=>{const playerId=uuid(data.playerId,"playerId"),reason=text(data.reason,"reason",500),action=String(data.action||"MOVE").toUpperCase();const previous=(await c.query("UPDATE corporation_memberships SET status='LEFT',left_at=now() WHERE player_id=$1 AND status='ACTIVE' RETURNING corporation_id",[playerId])).rows[0];let row={player_id:playerId,corporation_id:previous?.corporation_id||null,status:"LEFT"};if(action!=="REMOVE"){const corporationId=uuid(data.corporationId,"corporationId"),role=String(data.role||"MEMBER").toUpperCase();if(!["OWNER","OFFICER","MEMBER"].includes(role))fail(400,"INVALID_ROLE","Недопустимая роль");if(role==="OWNER")await c.query("UPDATE corporation_memberships SET role='MEMBER' WHERE corporation_id=$1 AND status='ACTIVE' AND role='OWNER'",[corporationId]);row=(await c.query("INSERT INTO corporation_memberships(id,corporation_id,player_id,role) VALUES($1,$2,$3,$4) RETURNING *",[randomUUID(),corporationId,playerId,role])).rows[0];}if(previous?.corporation_id){const remaining=Number((await c.query("SELECT count(*) FROM corporation_memberships WHERE corporation_id=$1 AND status='ACTIVE'",[previous.corporation_id])).rows[0].count);if(!remaining)await c.query("UPDATE corporations SET status='ARCHIVED' WHERE id=$1",[previous.corporation_id]);}await audit(c,data.operatorId||"operator","MEMBERSHIP_REPAIRED","corporation",row.corporation_id,{playerId,action,role:data.role,reason});return row;});broadcast([result.player_id,...await corporationPlayerIds(pool,result.corporation_id)],"corporation",result);return json(res,200,result);}
  if (path === "/api/v1/operator/tokens/bind" && method === "POST") { operator(req); const data = await body(req); const playerId = uuid(data.playerId,"playerId"); const serial = cleanSerial(data.serial); if (serial.length < 4 || serial.length > 128) fail(400, "INVALID_SERIAL", "Некорректный серийный номер"); const row = await tx(async (c) => { await c.query("DELETE FROM token_bindings WHERE player_id=$1 OR serial_hash=$2", [playerId, hash(serial)]); const result = (await c.query("INSERT INTO token_bindings(id,player_id,serial_hash,serial_hint) VALUES($1,$2,$3,$4) RETURNING id,player_id,serial_hint,bound_at", [randomUUID(), playerId, hash(serial), serial.slice(-8)])).rows[0]; await audit(c, "operator", "TOKEN_BOUND", "player", playerId, { serialHint: result.serial_hint }); return result; }); return json(res, 201, row); }
  if (path === "/api/v1/operator/pairing-sessions" && method === "POST") { operator(req); fail(410, "PAIRING_REMOVED", "Вход через Rutoken отключён. Используйте логин и пароль"); }
  if (path === "/api/v1/operator/tokens/identify" && method === "POST") { operator(req); const data = await body(req); const serial = cleanSerial(data.serial); const result = (await pool.query(`SELECT p.id,p.display_name,t.serial_hint FROM token_bindings t JOIN players p ON p.id=t.player_id WHERE t.serial_hash=$1 AND t.status='ACTIVE'`, [hash(serial)])).rows[0]; if (!result) fail(404, "TOKEN_NOT_BOUND", "Rutoken не привязан"); const rewards = (await pool.query("SELECT * FROM rewards WHERE player_id=$1 AND status IN ('READY_FOR_TERMINAL','READY_FOR_PICKUP') ORDER BY issued_at", [result.id])).rows; const redeemed=(await pool.query("SELECT r.id,r.type,r.redeemed_at,r.terminal_id,r.operator_id FROM rewards r WHERE r.player_id=$1 AND r.status='REDEEMED' ORDER BY r.redeemed_at DESC LIMIT 10",[result.id])).rows; return json(res, 200, { player: result, rewards, redeemed }); }
  let match = path.match(/^\/api\/v1\/operator\/rewards\/([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})\/redeem$/);
  if (match && method === "POST") { operator(req); const data = await body(req); const serial = cleanSerial(data.serial); const reward = await tx(async (c) => { const row = (await c.query(`SELECT r.* FROM rewards r JOIN token_bindings t ON t.player_id=r.player_id WHERE r.id=$1 AND t.serial_hash=$2 FOR UPDATE OF r`, [match[1], hash(serial)])).rows[0]; if (!row) fail(404, "REWARD_NOT_FOUND", "Награда не найдена для этого Rutoken"); if (!["READY_FOR_TERMINAL","READY_FOR_PICKUP"].includes(row.status)) fail(409, "REWARD_ALREADY_PROCESSED", "Награда уже обработана"); const operatorId=text(data.operatorId || "organizer", "operatorId"); const terminalId=text(data.terminalId||"organizer-terminal","terminalId"); await c.query("UPDATE rewards SET status='REDEEMING' WHERE id=$1",[row.id]); const updated = (await c.query("UPDATE rewards SET status='REDEEMED',redeemed_at=now(),redeemed_by=$2,operator_id=$2,terminal_id=$3 WHERE id=$1 RETURNING *", [row.id, operatorId,terminalId])).rows[0]; await c.query("INSERT INTO reward_redemptions(id,reward_id,player_id,terminal_id,operator_id,identification_method) VALUES($1,$2,$3,$4,$5,'RUTOKEN') ON CONFLICT(reward_id) DO NOTHING",[randomUUID(),row.id,row.player_id,terminalId,operatorId]); await audit(c, operatorId, "REWARD_REDEEMED", "reward", row.id); return updated; }); broadcast([reward.player_id],"reward",reward); return json(res, 200, reward); }
  if (path === "/api/v1/operator/rewards/redeem-batch" && method === "POST") { operator(req); const data = await body(req); const rewardIds = Array.isArray(data.rewardIds) ? [...new Set(data.rewardIds.map(value=>uuid(value,"rewardIds")))].slice(0,50) : []; if (!rewardIds.length) fail(400, "REWARDS_REQUIRED", "Выберите хотя бы одну награду"); const methodName = data.serial ? "RUTOKEN" : "MANUAL"; const result = await tx(async (c) => { const rows = (await c.query("SELECT * FROM rewards WHERE id=ANY($1::uuid[]) AND player_id=$2 FOR UPDATE", [rewardIds, uuid(data.playerId,"playerId")])).rows; if (rows.length !== rewardIds.length || rows.some((x)=>!["READY_FOR_TERMINAL","READY_FOR_PICKUP"].includes(x.status))) fail(409, "REWARD_NOT_READY", "Часть наград недоступна для выдачи"); if (data.serial) { const binding = (await c.query("SELECT 1 FROM token_bindings WHERE player_id=$1 AND serial_hash=$2 AND status='ACTIVE'", [data.playerId, hash(cleanSerial(data.serial))])).rows[0]; if (!binding) fail(403, "TOKEN_MISMATCH", "Рутокен не принадлежит выбранному участнику"); } const terminalId = text(data.terminalId || "organizer-terminal", "terminalId"); const operatorId = text(data.operatorId || "organizer", "operatorId"); await c.query("UPDATE rewards SET status='REDEEMING' WHERE id=ANY($1::uuid[])", [rewardIds]); const redeemed = (await c.query("UPDATE rewards SET status='REDEEMED',redeemed_at=now(),redeemed_by=$2,terminal_id=$3,operator_id=$2 WHERE id=ANY($1::uuid[]) RETURNING *", [rewardIds, operatorId, terminalId])).rows; for (const reward of redeemed) await c.query("INSERT INTO reward_redemptions(id,reward_id,player_id,terminal_id,operator_id,identification_method) VALUES($1,$2,$3,$4,$5,$6)", [randomUUID(), reward.id, reward.player_id, terminalId, operatorId, methodName]); await audit(c, operatorId, "REWARDS_REDEEMED", "player", data.playerId, { rewardIds, terminalId, identificationMethod: methodName }); return redeemed; }); broadcast([data.playerId], "reward", { action: "redeemed", rewards: result }); return json(res, 200, { rewards: result }); }
  if (path === "/api/v1/operator/system-nodes" && method === "GET") { operator(req); return json(res, 200, (await pool.query("SELECT n.*,c.name corporation_name,c.corporation_type FROM nodes n LEFT JOIN corporations c ON c.id=n.corporation_id WHERE n.owner_type='SYSTEM' ORDER BY c.name NULLS FIRST,n.created_at DESC")).rows); }
  if (path === "/api/v1/operator/system-nodes" && method === "POST") { operator(req); const data = await body(req); const type = text(data.serverType, "serverType", 40).toUpperCase(); if (!serverTypes.has(type)) fail(400, "INVALID_SERVER_TYPE", "Неизвестный тип сервера"); const difficulty = integer(data.difficulty, "difficulty", 1, 5); const isGateway = data.isGateway === true; const parentNodeId = data.parentNodeId ? uuid(data.parentNodeId,"parentNodeId") : null; if (isGateway && parentNodeId) fail(400, "INVALID_TOPOLOGY", "Шлюз нельзя разместить за другим шлюзом"); if (parentNodeId) { const parent = (await pool.query("SELECT id FROM nodes WHERE id=$1 AND owner_type='SYSTEM' AND is_gateway=true AND status='AVAILABLE'", [parentNodeId])).rows[0]; if (!parent) fail(400, "GATEWAY_NOT_FOUND", "Выбранный пограничный шлюз не найден"); } const loot = { credits: integer(data.credits ?? difficulty * 250, "credits", 0, 1000000), experience: integer(data.experience ?? difficulty * 40, "experience", 0, 100000), rewardType: rewardTypes[type], description: String(data.rewardDescription || "").slice(0, 500), terminalRequired: data.terminalRequired === true || difficulty === 5, components: Array.isArray(data.components) ? data.components.map(String).slice(0, 20) : [] }; const mission = createMission(type, difficulty); const name=text(data.name,"name"); const vfs=data.vfs && typeof data.vfs==="object" ? data.vfs : defaultVfs({name,server_type:type}); const row = (await pool.query(`INSERT INTO nodes(id,owner_type,name,server_type,difficulty,difficulty_rating,loot,ai_profile,parent_node_id,visibility,is_gateway,spawn_mode,cooldown_seconds,global_stock,attempts_limit,schedule,content_status,vfs) VALUES($1,'SYSTEM',$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17) RETURNING *`, [randomUUID(), name, type, difficulty, difficulty*20, loot, { strategy: mission.type, stages: mission.state.mission.stages.length, level: difficulty, ...(data.aiProfile||{}) }, parentNodeId, parentNodeId ? "BEHIND_GATEWAY" : "PUBLIC", isGateway, String(data.spawnMode||"INSTANCED_PER_PLAYER"),Math.max(0,Number(data.cooldownSeconds||0)),data.globalStock??null,data.attemptsLimit??null,data.schedule||{},String(data.contentStatus||"PUBLISHED"),vfs])).rows[0]; await pool.query("INSERT INTO audit_log(actor_id,action,entity_type,entity_id,details) VALUES('operator','SYSTEM_NODE_CREATED','node',$1,$2)", [row.id, { type, difficulty, loot, isGateway, parentNodeId, spawnMode:row.spawn_mode, firstGameType: mission.type, stages: mission.state.mission.stages.length }]); return json(res, 201, row); }
  if (path === "/api/v1/operator/system-templates" && method === "GET") { operator(req); return json(res, 200, (await pool.query(`SELECT t.*,(SELECT count(*)::int FROM nodes n WHERE n.template_id=t.id) spawned_nodes,(SELECT count(*)::int FROM incidents i JOIN nodes n ON n.id=i.target_node_id WHERE n.template_id=t.id) attempts,(SELECT count(*)::int FROM incidents i JOIN nodes n ON n.id=i.target_node_id WHERE n.template_id=t.id AND i.winner_role='ATTACKER') attacker_wins,(SELECT coalesce(sum(r.credits),0)::bigint FROM rewards r JOIN incidents i ON i.id=r.incident_id JOIN nodes n ON n.id=i.target_node_id WHERE n.template_id=t.id) credits_issued FROM system_node_templates t ORDER BY t.code,t.version DESC`)).rows); }
  if (path === "/api/v1/operator/system-templates" && method === "POST") { operator(req); const data = await body(req); const validation = validateSystemTemplate(data); if (!validation.valid) fail(400, "INVALID_TEMPLATE", validation.errors.join("; ")); const type = text(data.serverType,"serverType",40).toUpperCase(); if (!serverTypes.has(type) && type !== "CUSTOM_SCENARIO") fail(400,"INVALID_SERVER_TYPE","Неизвестный тип сервера"); const code = text(data.code,"code",64).toUpperCase(); const version = Number((await pool.query("SELECT coalesce(max(version),0)+1 version FROM system_node_templates WHERE code=$1",[code])).rows[0].version); const row = (await pool.query(`INSERT INTO system_node_templates(id,code,version,name,server_type,difficulty,ai_profile,minigames,loot_table,reward_policy,spawn_mode,cooldown_seconds,attempts_limit,global_stock,schedule,vfs,status) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,'DRAFT') RETURNING *`, [randomUUID(),code,version,text(data.name,"name",96),type,integer(data.difficulty,"difficulty",1,5),data.aiProfile||{},data.minigames,data.lootTable||{},data.rewardPolicy||{},validation.spawnMode,Math.max(0,Number(data.cooldownSeconds||0)),data.attemptsLimit||null,data.globalStock||null,data.schedule||{},data.vfs||{}])).rows[0]; return json(res,201,row); }
  let spawnTemplateMatch = path.match(/^\/api\/v1\/operator\/system-templates\/([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})\/spawn$/);
  if (spawnTemplateMatch && method === "POST") { operator(req); const data=await body(req); const template=(await pool.query("SELECT * FROM system_node_templates WHERE id=$1 AND status='PUBLISHED'",[spawnTemplateMatch[1]])).rows[0];if(!template)fail(404,"TEMPLATE_NOT_PUBLISHED","Опубликованный шаблон не найден");const type=template.server_type==="CUSTOM_SCENARIO"?"INFORMATION":template.server_type;const parentId=data.parentNodeId?uuid(data.parentNodeId,"parentNodeId"):null;if(parentId&&!((await pool.query("SELECT 1 FROM nodes WHERE id=$1 AND owner_type='SYSTEM' AND status='AVAILABLE'",[parentId])).rows[0]))fail(404,"PARENT_NOT_FOUND","Родительский узел не найден");const id=randomUUID(),name=String(data.name||template.name).slice(0,64);const row=(await pool.query(`INSERT INTO nodes(id,corporation_id,owner_type,name,server_type,difficulty,difficulty_rating,loot,ai_profile,parent_node_id,visibility,is_gateway,template_id,template_version,rules_version,spawn_mode,cooldown_seconds,global_stock,attempts_limit,schedule,content_status,vfs) VALUES($1,$2,'SYSTEM',$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,'1.11.0',$14,$15,$16,$17,$18,'PUBLISHED',$19) RETURNING *`,[id,data.corporationId?uuid(data.corporationId,"corporationId"):null,name,type,template.difficulty,template.difficulty*20,template.loot_table,template.ai_profile,parentId,parentId?"BEHIND_GATEWAY":"PUBLIC",data.isGateway===true,template.id,template.version,template.spawn_mode,template.cooldown_seconds,template.global_stock,template.attempts_limit,template.schedule,Object.keys(template.vfs||{}).length?template.vfs:defaultVfs({name,server_type:type})])).rows[0];await audit(pool,data.operatorId||"operator","SYSTEM_TEMPLATE_SPAWNED","node",id,{templateId:template.id,templateVersion:template.version});return json(res,201,row);}
  let templateMatch = path.match(/^\/api\/v1\/operator\/system-templates\/([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})\/(publish|test|archive|clone)$/);
  if (templateMatch && method === "POST") { operator(req); const action = templateMatch[2]; const current = (await pool.query("SELECT * FROM system_node_templates WHERE id=$1",[templateMatch[1]])).rows[0]; if(!current) fail(404,"TEMPLATE_NOT_FOUND","Шаблон не найден"); if(action === "test") return json(res,200,{ok:true,preview:{mission:createMission(current.server_type === "CUSTOM_SCENARIO" ? "INFORMATION" : current.server_type,current.difficulty),expectedCredits:Number(current.loot_table?.credits||0)}}); if(action === "clone") { const version=Number((await pool.query("SELECT max(version)+1 version FROM system_node_templates WHERE code=$1",[current.code])).rows[0].version); const row=(await pool.query(`INSERT INTO system_node_templates(id,code,version,name,server_type,difficulty,ai_profile,minigames,loot_table,reward_policy,spawn_mode,cooldown_seconds,attempts_limit,global_stock,schedule,vfs,status) SELECT $1,code,$2,name,server_type,difficulty,ai_profile,minigames,loot_table,reward_policy,spawn_mode,cooldown_seconds,attempts_limit,global_stock,schedule,vfs,'DRAFT' FROM system_node_templates WHERE id=$3 RETURNING *`,[randomUUID(),version,current.id])).rows[0]; return json(res,201,row); } const status=action === "publish" ? "PUBLISHED" : "ARCHIVED"; const row=(await pool.query("UPDATE system_node_templates SET status=$2 WHERE id=$1 RETURNING *",[current.id,status])).rows[0]; return json(res,200,row); }
  if(path==="/api/v1/operator/approval-requests/batch"&&method==="POST"){operator(req);const data=await body(req),ids=Array.isArray(data.requestIds)?[...new Set(data.requestIds.map(value=>uuid(value,"requestIds")))].slice(0,50):[],decision=String(data.decision||"").toUpperCase();if(!ids.length||!["APPROVE","REJECT"].includes(decision))fail(400,"INVALID_BATCH","Выберите заявки и решение");const results=await tx(async c=>{const requests=(await c.query("SELECT * FROM approval_requests WHERE id=ANY($1::uuid[]) FOR UPDATE",[ids])).rows;if(requests.length!==ids.length)fail(404,"REQUEST_NOT_FOUND","Часть заявок не найдена");const output=[];for(const request of requests){if(decision==="APPROVE"){if(request.status!=="PENDING_OPERATOR"||!request.reserved)fail(409,"REQUEST_NOT_READY",`Заявка ${request.id} не готова`);const kind=request.request_type==="IMPLANT_PURCHASE"?"implants":"scripts",item=findCatalogItem(kind,request.item_code);if(!item)fail(400,"ITEM_NOT_FOUND","Предмет отсутствует в каталоге");const created=(await c.query("INSERT INTO player_items(id,player_id,item_kind,item_code,slot,charges,metadata) VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING *",[randomUUID(),request.player_id,kind==="implants"?"IMPLANT":"SCRIPT",item.code,item.slot||null,item.charges??null,item])).rows[0];await c.query("UPDATE approval_requests SET status='APPROVED',operator_id=$2,reason=$3,decided_at=now() WHERE id=$1",[request.id,data.operatorId||"operator",String(data.reason||"Пакетное подтверждение").slice(0,500)]);output.push({requestId:request.id,playerId:request.player_id,status:"APPROVED",item:created});}else{if(!["PENDING_CORPORATE","PENDING_OPERATOR"].includes(request.status))fail(409,"REQUEST_FINAL",`Заявка ${request.id} уже обработана`);if(request.reserved){const ownerType=request.funding_type==="CORPORATION"?"CORPORATION":"PLAYER",ownerId=ownerType==="CORPORATION"?request.corporation_id:request.player_id;if(ownerType==="CORPORATION")await c.query("UPDATE corporations SET credits=credits+$2 WHERE id=$1",[ownerId,request.cost_credits]);else await c.query("UPDATE players SET personal_credits=personal_credits+$2 WHERE id=$1",[ownerId,request.cost_credits]);await changeResources(c,ownerType,ownerId,request.cost_resources,1);}await c.query("UPDATE approval_requests SET status='REJECTED',operator_id=$2,reason=$3,decided_at=now() WHERE id=$1",[request.id,data.operatorId||"operator",String(data.reason||"Пакетное отклонение").slice(0,500)]);output.push({requestId:request.id,playerId:request.player_id,status:"REJECTED"});}}await audit(c,data.operatorId||"operator","APPROVAL_BATCH_DECIDED","approval_request",null,{ids,decision});return output;});for(const result of results)broadcast([result.playerId],"approval",result);return json(res,200,{results});}
  if (path === "/api/v1/operator/approval-requests" && method === "GET") { operator(req); return json(res,200,(await pool.query(`SELECT r.*,p.display_name,c.name corporation_name FROM approval_requests r JOIN players p ON p.id=r.player_id LEFT JOIN corporations c ON c.id=r.corporation_id WHERE r.status IN ('PENDING_CORPORATE','PENDING_OPERATOR') ORDER BY r.created_at`)).rows); }
  let approvalMatch = path.match(/^\/api\/v1\/operator\/approval-requests\/([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})\/(approve|reject|revoke)$/);
  if (approvalMatch && method === "POST") { operator(req); const data=await body(req); const decision=approvalMatch[2]; const result=await tx(async(c)=>{
    const request=(await c.query("SELECT * FROM approval_requests WHERE id=$1 FOR UPDATE",[approvalMatch[1]])).rows[0]; if(!request) fail(404,"REQUEST_NOT_FOUND","Заявка не найдена");
    if(decision==="approve"){
      if(request.status!=="PENDING_OPERATOR"||!request.reserved)fail(409,"REQUEST_NOT_READY","Заявка не согласована или ресурсы не зарезервированы");
      const kind=request.request_type==="IMPLANT_PURCHASE"?"implants":"scripts",item=findCatalogItem(kind,request.item_code);if(!item)fail(400,"ITEM_NOT_FOUND","Предмет отсутствует в каталоге");
      const created=(await c.query("INSERT INTO player_items(id,player_id,item_kind,item_code,slot,charges,metadata) VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING *",[randomUUID(),request.player_id,kind==="implants"?"IMPLANT":"SCRIPT",item.code,item.slot||null,item.charges??null,item])).rows[0];
      await c.query("UPDATE approval_requests SET status='APPROVED',operator_id=$2,reason=$3,decided_at=now() WHERE id=$1",[request.id,data.operatorId||"operator",String(data.reason||"").slice(0,500)]);return {requestId:request.id,playerId:request.player_id,status:"APPROVED",item:created};
    }
    if(!["PENDING_CORPORATE","PENDING_OPERATOR","APPROVED"].includes(request.status))fail(409,"REQUEST_FINAL","Заявка уже обработана");const status=decision==="revoke"?"REVOKED":"REJECTED";
    if(decision==="revoke")await c.query("UPDATE player_items SET status='REVOKED' WHERE player_id=$1 AND item_code=$2",[request.player_id,request.item_code]);
    if(decision==="reject"&&request.reserved){const ownerType=request.funding_type==="CORPORATION"?"CORPORATION":"PLAYER",ownerId=ownerType==="CORPORATION"?request.corporation_id:request.player_id;if(ownerType==="CORPORATION"&&ownerId)await c.query("UPDATE corporations SET credits=credits+$2 WHERE id=$1",[ownerId,request.cost_credits]);else await c.query("UPDATE players SET personal_credits=personal_credits+$2 WHERE id=$1",[ownerId,request.cost_credits]);await changeResources(c,ownerType,ownerId,request.cost_resources,1);}
    await c.query("UPDATE approval_requests SET status=$2,operator_id=$3,reason=$4,decided_at=now() WHERE id=$1",[request.id,status,data.operatorId||"operator",text(data.reason||"Решение организатора","reason",500)]);return {requestId:request.id,playerId:request.player_id,status};
  });broadcast([result.playerId],"approval",result);return json(res,200,result);}
  match = path.match(/^\/api\/v1\/operator\/system-nodes\/([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})$/);
  if (match && method === "PATCH") { operator(req); const data = await body(req); const status = text(data.status, "status", 20).toUpperCase(); if (!["AVAILABLE", "DISABLED"].includes(status)) fail(400, "INVALID_STATUS", "Допустимо AVAILABLE или DISABLED"); const row = (await pool.query("UPDATE nodes SET status=$2 WHERE id=$1 AND owner_type='SYSTEM' RETURNING *", [match[1], status])).rows[0]; if (!row) fail(404, "NODE_NOT_FOUND", "Сервер не найден"); return json(res, 200, row); }
  if (path === "/api/v1/operator/audit" && method === "GET") { operator(req); return json(res, 200, (await pool.query("SELECT * FROM audit_log ORDER BY id DESC LIMIT 300")).rows); }

  if (path === "/api/v1/auth/pair" && method === "POST") fail(410, "PAIRING_REMOVED", "Вход через Rutoken отключён. Используйте логин и пароль");

  if (path === "/api/v1/events" && method === "GET") {
    const player = await consumeEventTicket(url.searchParams.get("ticket"));
    res.writeHead(200, { ...securityHeaders, "content-type": "text/event-stream", "cache-control": "no-store", connection: "keep-alive" });
    const lastEventId=String(req.headers["last-event-id"]||"");
    if(lastEventId){const cursor=(await pool.query("SELECT id FROM event_log WHERE event_id=$1 AND player_id=$2",[lastEventId,player.id])).rows[0];if(cursor){const replay=(await pool.query("SELECT event_id,event_type,payload FROM event_log WHERE player_id=$1 AND id>$2 ORDER BY id LIMIT 100",[player.id,cursor.id])).rows;for(const event of replay)res.write(`id: ${event.event_id}\nevent: ${event.event_type}\ndata: ${JSON.stringify(event.payload)}\n\n`);}}
    const snapshot={eventId:randomUUID(),type:"state.snapshot",timestamp:new Date().toISOString(),serverSequence:await sharedRequest('sequence', {count:1}),payload:await state(player, url.searchParams.get("compact") === "1")};
    res.write(`id: ${snapshot.eventId}\nevent: state.snapshot\ndata: ${JSON.stringify(snapshot)}\n\n`); const set = streams.get(player.id) || new Set(); set.add(res); streams.set(player.id, set); sharedRequest('connection', {playerId:player.id,delta:1}).catch(()=>res.destroy()); const timer = setInterval(() => res.write(": ping\n\n"), 25000); req.on("close", () => { clearInterval(timer); sharedRequest('connection', {playerId:player.id,delta:-1}).catch(()=>{}); set.delete(res); if (!set.size) streams.delete(player.id); }); return;
  }

  const player = await playerAuth(req);
  const segmentRoute=waveEnabled && method==='GET' && path.match(/^\/api\/v1\/wave1\/gateways\/([^/]+)\/segment$/);
  if(segmentRoute) {
    const gateway=uuid(segmentRoute[1]);
    const segment=await tx(async c=>{
      const m=await membership(c,player.id);
      if(!m) return null;
      const wave=await settle(c,m.corporation_id,{actorId:player.id});
      const segment=await readSegment(c,player.id,gateway,await gameTime(c));
      if(segment && segment.expiresAt===null && wave.training.netrunner)
        segment.defense=await defenseView(c,m.corporation_id,segment.now,player.id);
      if(segment?.expiresAt!=null && wave.training.target) {
        const {phase,version,canAct,message,seconds,protected:protectedTarget,availableStock,allowance}=wave.training;
        const capacity=wave.recovery?.storageUpgrade?.current.capacity??0;
        segment.raid={phase,version,canAct,canCancel:wave.training.canCancel,canDisconnect:wave.training.canDisconnect,message,seconds,protectedTarget,
          limit:Math.max(0,Math.min(10,availableStock,allowance,capacity-wave.occupied-wave.reserved))};
      }
      return segment;
    });
    if(!segment) fail(404,'SEGMENT_UNAVAILABLE','Доступ к внутренней сети закрыт');
    return json(res,200,segment);
  }
  if(waveEnabled && path==='/api/v1/cli' && method==='POST') {
    const data=await body(req);
    const source=String(data.input??'').trim();
    const {nodes:rows,corporation}=await state(player,true);
    const args=source.split(/\s+/);
    if(args[0]==='nodes') return json(res,200,{output:rows.map(n=>`${n.id} ${n.name} · ${n.corporation_name||'Системная цель'}`),currentPath:'/'});
    if(args[0]==='connect') {
      if(!rows.some(n=>n.id===args[1] && n.is_gateway && n.corporation_id!==corporation?.id)) fail(404,'NODE_NOT_DISCOVERED','Выберите обнаруженный чужой шлюз');
      return json(res,200,{action:{type:'ATTACK',targetNodeId:args[1]},currentPath:'/'});
    }
    if(args[0]==='help') return json(res,200,{output:['nodes · connect <ID>'],currentPath:'/'});
    fail(409,'WAVE1_DEMO','Доступные команды: nodes, connect, help');
  }
  if(waveEnabled && method==='POST' && path==='/api/v1/wave1/personal-data') {
    fail(410,'PERSONAL_DATA_RETIRED','Игровые данные принадлежат компании');
  }
  if(waveEnabled && path==='/api/v1/wave1/sales' && method==='POST') {
    const data=await body(req);
    const member=await membership(pool,player.id);
    if(!member) fail(403,'MEMBERSHIP_REQUIRED','Требуется членство в компании');
    if(uuid(data.companyId,'companyId')!==member.corporation_id) fail(409,'COMPANY_CHANGED','Изменилось членство в компании');
    const sale={action:data.action};
    if(sale.action==='create') {
      sale.node=uuid(data.node,'node');
      sale.buyerName=text(data.buyerName,'buyerName',120);
      sale.requestId=uuid(data.requestId,'requestId');
      if(typeof data.price!=='string' || !/^\d+$/.test(data.price) || !Number.isSafeInteger(data.units) || data.units<0)
        fail(400,'INVALID_QUOTE','Нужны цена и остаток из предпросмотра');
      Object.assign(sale,{price:data.price,units:data.units});
    } else if(['withdraw','preview','accept'].includes(sale.action)) {
      sale.proposalId=uuid(data.proposalId,'proposalId');
      if(sale.action==='accept') {
        sale.requestId=uuid(data.requestId,'requestId');
        if(![data.price,data.debt].every(v=>typeof v==='string' && /^(0|[1-9]\d*)$/.test(v)) || !Number.isSafeInteger(data.units) || data.units<0)
          fail(400,'INVALID_QUOTE','Подтвердите цену, остаток данных и долг');
        Object.assign(sale,{price:data.price,units:data.units,debt:data.debt});
      }
    }
    else fail(400,'INVALID_ACTION','Неизвестная операция продажи');
    const result=await tx(c=>settle(c,member.corporation_id,{sale,actorId:player.id,fail}));
    return json(res,result.error?409:200,result);
  }
  if(waveEnabled && path==='/api/v1/wave1/bids' && method==='POST') {
    const data=await body(req);
    if(!['bid','bid-preview'].includes(data.action)) fail(400,'INVALID_ACTION','Неизвестная операция');
    const offer={action:data.action,amount:data.amount,forecastToken:data.forecastToken,lotId:uuid(data.lotId,'lotId'),requestId:uuid(data.requestId,'requestId')};
    const m=await membership(pool,player.id);
    if(!m) fail(403,'MEMBERSHIP_REQUIRED','Требуется членство в компании');
    if(data.companyId!==undefined && data.companyId!==m.corporation_id)
      fail(409,'BID_COMPANY_CHANGED','Изменилось членство в корпорации');
    const result=await tx(c=>settle(c,m.corporation_id,{offer,actorId:player.id,fail}));
    return json(res,result.error?409:200,result);
  }
  if(waveEnabled && path==='/api/v1/wave1/recovery' && method==='POST') {
    const data=await body(req);
    const recovery={...data,requestId:uuid(data.requestId,'requestId')};
    const member=await membership(pool,player.id);
    if(!member) fail(403,'MEMBERSHIP_REQUIRED','Требуется членство в компании');
    return json(res,200,await tx(c=>settle(c,member.corporation_id,{recovery,actorId:player.id,fail})));
  }
  if(waveEnabled && ['/api/v1/wave1/storage-upgrade','/api/v1/wave1/equipment-upgrade'].includes(path) && method==='POST') {
    const data=await body(req);
    const funding={...data,equipment:path.endsWith('/equipment-upgrade'),node:uuid(data.node,'node'),requestId:uuid(data.requestId,'requestId')};
    const member=await membership(pool,player.id);
    if(!member) fail(403,'MEMBERSHIP_REQUIRED','Требуется членство в компании');
    return json(res,200,await tx(async c=>{
      const {receipt,install}=await settle(c,member.corporation_id,{actorId:player.id,funding,fail});
      if(install) await payServerWork(c,member.corporation_id,player.id,'upgrade',funding.node,funding.requestId,fail,economyEntry);
      return receipt;
    }));
  }
  if(waveEnabled && ['/api/v1/wave1/support','/api/v1/wave1/replacement-storage'].includes(path) && method==='POST') {
    const data=await body(req), key=uuid(data.requestId,'requestId');
    const member=await membership(pool,player.id);
    if(!member) fail(403,'MEMBERSHIP_REQUIRED','Требуется членство в компании');
    const result=await tx(async c=>{
      if(data.action!==undefined && !['preview','confirm'].includes(data.action)) fail(400,'INVALID_ACTION','Неизвестная операция покупки');
      const purchase={action:data.action,quote:data.quote,requestId:key};
      const replacement=path.endsWith('/replacement-storage');
      if(replacement) {
        if(!purchase.action) fail(400,'INVALID_ACTION','Требуется предпросмотр или подтверждение');
        if(uuid(data.companyId,'companyId')!==member.corporation_id) fail(409,'COMPANY_CHANGED','Изменилась компания');
        purchase.kind='replacement';
        purchase.sale=uuid(data.sale,'sale');
        if(purchase.action==='confirm' && typeof data.quote!=='string') fail(400,'INVALID_QUOTE','Требуется подтверждение условий');
      }
      const result=await settle(c,member.corporation_id,{actorId:player.id,purchase,fail});
      if(result.created) await payServerWork(c,member.corporation_id,player.id,'purchase',replacement?result.receipt.node:result.node_id,key,fail,economyEntry);
      if(replacement && result.receipt) return result.receipt;
      return result;
    });
    return json(res,200,result);
  }
  if(waveEnabled && path==='/api/v1/wave1/transfer-receipts' && method==='GET') {
    const company=uuid(url.searchParams.get('companyId'),'companyId');
    const cursor=url.searchParams.get('before');
    if(!/^\d{1,10}$/.test(cursor) || Number(cursor)>2147483647) fail(400,'INVALID_VERSION','Неверная версия квитанции');
    return json(res,200,await transferHistory(pool,company,player.id,Number(cursor)));
  }
  if (waveGatewayScan || (waveEnabled && path === '/api/v1/wave1/training' && method === 'POST')) {
    const data=await body(req);
    const cmd=waveGatewayScan?{action:'scan',gateway:uuid(data.targetNodeId,'targetNodeId'),version:data.version}:data;
    const member=await membership(pool,player.id);
    if(!member) fail(403,'MEMBERSHIP_REQUIRED','Требуется членство в компании');
    return json(res,200,await tx(c=>settle(c,member.corporation_id,{command:cmd,actorId:player.id,fail})));
  }
  if (waveEnabled && path === '/api/v1/wave1/storage-mode' && method === 'POST') {
    const data=await body(req);
    if (!['accumulate','monetize','auto'].includes(data.mode)) fail(400,'INVALID_MODE','Неизвестный режим хранилища');
    const member=await membership(pool,player.id);
    if (!member) fail(403,'MEMBERSHIP_REQUIRED','Требуется членство в компании');
    return json(res,200,await tx(c=>settle(c,member.corporation_id,{newMode:data.mode,actorId:player.id,fail})));
  }
  const payrollRoute = path.match(/^\/api\/v1\/corporations\/members\/([^/]+)\/payroll$/);
  if (payrollRoute && method === "PATCH") {
    const targetId = uuid(payrollRoute[1], "playerId"), data = await body(req);
    if(waveEnabled && data.hack_data_pct!==undefined && data.hack_data_pct!==0)
      fail(400,'COMPANY_DATA_ONLY','Все данные поступают компании');
    const corpId = await tx(async c => {
      const actor = await managementMembership(c,player.id);
      if (!actor || !(["OWNER","DEPUTY"].includes(actor.role) || actor.accountant)) fail(403,"FORBIDDEN","Нужны полномочия директора или бухгалтера");
      const target = (await c.query("SELECT * FROM corporation_memberships WHERE corporation_id=$1 AND player_id=$2 AND status='ACTIVE' FOR UPDATE",[actor.corporation_id,targetId])).rows[0];
      if (!target) fail(404,"MEMBER_NOT_FOUND","Участник не найден");
      if (data.version !== target.payroll_version) fail(409,"STALE_RATE","Настройки уже изменились. Обновите страницу.");
      if (data.accountant !== undefined && (!['OWNER','DEPUTY'].includes(actor.role) || typeof data.accountant !== 'boolean')) fail(403,"FORBIDDEN","Бухгалтера назначает директор или заместитель");
      const settings = {};
      for (const [field,max] of Object.entries({hack_credit_pct:100,hack_data_pct:100,purchase_pay:1000000,upgrade_pay:1000000})) {
        const value = data[field] === undefined ? target[field] : data[field];
        if (!Number.isSafeInteger(value) || value<0 || value>max) fail(400,"INVALID_RATE","Недопустимая ставка");
        settings[field] = value;
      }
      settings.accountant = data.accountant ?? target.accountant;
      await c.query("UPDATE corporation_memberships SET hack_credit_pct=$2,hack_data_pct=$3,purchase_pay=$4,upgrade_pay=$5,accountant=$6,payroll_version=payroll_version+1 WHERE id=$1",[target.id,settings.hack_credit_pct,settings.hack_data_pct,settings.purchase_pay,settings.upgrade_pay,settings.accountant]);
      await audit(c,player.id,"PAYROLL_CHANGED","corporation",actor.corporation_id,{targetId,...settings,previousVersion:target.payroll_version});
      return actor.corporation_id;
    });
    broadcast(await corporationPlayerIds(pool,corpId),"corporation",{corporationId:corpId});
    return json(res,200,{ok:true});
  }
  if (path === "/api/v1/me" && method === "GET") return json(res, 200, profileReference(await state(player, url.searchParams.get("compact") === "1"), url.searchParams.get('reference') || ''));
  if (path === "/api/v1/leaderboard" && method === "GET") return json(res, 200, await rankingCache.get("all", () => leaderboard()));
  if (path === "/api/v1/events-ticket" && method === "POST") return json(res, 201, { ticket: await makeEventTicket(player.id), expiresIn: 30 });
  if (path === "/api/v1/auth/logout" && method === "POST") { await pool.query("UPDATE player_sessions SET revoked_at=now() WHERE id=$1", [player.session_id]); return json(res, 200, { ok: true }); }
  if (path === "/api/v1/session/presence" && method === "POST") { const data=await body(req);await pool.query("UPDATE player_sessions SET backgrounded_at=CASE WHEN $2 THEN now() ELSE NULL END,last_seen_at=now() WHERE id=$1",[player.session_id,data.backgrounded===true]);return json(res,200,{ok:true,reconnectSeconds:sessionLimits(await currentGameSession()).reconnectSeconds}); }
  if (path === "/api/v1/auth/password/recovery-code" && method === "POST") { const recovery = makeRecoveryCode(); await tx(async (c) => { await c.query("UPDATE players SET password_recovery_hash=$2,password_recovery_issued_at=now() WHERE id=$1", [player.id, recovery.hash]); await audit(c, player.id, "RECOVERY_CODE_ROTATED", "player", player.id); }); return json(res, 200, { recoveryCode: recovery.code }); }
  if (path === "/api/v1/corporations" && method === "POST") { const data = await body(req); const corp = await tx(async (c) => { if (await membership(c, player.id, true)) fail(409, "ALREADY_IN_CORPORATION", "Игрок уже состоит в корпорации"); const id = randomUUID(); const created = (await c.query("INSERT INTO corporations(id,name) VALUES($1,$2) RETURNING *", [id, text(data.name, "name")])).rows[0]; await c.query("INSERT INTO corporation_memberships(id,corporation_id,player_id,role) VALUES($1,$2,$3,'OWNER')", [randomUUID(), id, player.id]); await c.query(`INSERT INTO nodes(id,corporation_id,owner_type,name,server_type,difficulty,loot,is_gateway) VALUES($1,$2,'PLAYER',$3,'INFRASTRUCTURE',1,$4,true)`, [randomUUID(), id, `${created.name} — Gateway`, { credits: 100 }]); await audit(c, player.id, "CORPORATION_CREATED", "corporation", id); return created; }); return json(res, 201, corp); }
  if (path === "/api/v1/corporations/invitations" && method === "POST") { const data = await body(req); const invite = await tx(async (c) => { const m = await managementMembership(c,player.id);
    const acting=waveEnabled && m && (await waveMember(c,m.corporation_id,player.id))?.actingDirector;
    if (!m || (!acting && !["OWNER", "DEPUTY", "OFFICER"].includes(m.role))) fail(403, "FORBIDDEN", "Приглашать может директор, и. о., заместитель или офицер"); const count = Number((await c.query("SELECT count(*) FROM corporation_memberships WHERE corporation_id=$1 AND status='ACTIVE'", [m.corporation_id])).rows[0].count); if (count >= m.member_limit) fail(409, "MEMBER_LIMIT", "Достигнут лимит участников"); const candidates=(await c.query("SELECT id,(lower(username)=lower($1)) AS exact_login FROM players WHERE status='ACTIVE' AND (lower(username)=lower($1) OR lower(display_name)=lower($1)) ORDER BY exact_login DESC LIMIT 2",[text(data.playerName,"playerName")])).rows;
    if(candidates.length>1&&!candidates[0].exact_login) fail(409,"AMBIGUOUS_NAME","Укажите уникальный логин игрока");
    const target=candidates[0]; if (!target) fail(404, "PLAYER_NOT_FOUND", "Игрок не найден"); if (await membership(c, target.id)) fail(409, "TARGET_ALREADY_MEMBER", "Игрок уже в корпорации"); const row = (await c.query("INSERT INTO corporation_invitations(id,corporation_id,target_player_id,invited_by_player_id,expires_at) VALUES($1,$2,$3,$4,now()+interval '24 hours') RETURNING *", [randomUUID(), m.corporation_id, target.id, player.id])).rows[0]; return row; }); broadcast([invite.target_player_id], "invitation", { id: invite.id }); return json(res, 201, invite); }
  match = path.match(/^\/api\/v1\/corporations\/invitations\/([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})\/accept$/);
  if (match && method === "POST") {
    const corpId=await tx(async c=>{
      const invite=(await c.query("SELECT * FROM corporation_invitations WHERE id=$1 AND target_player_id=$2 FOR UPDATE",[match[1],player.id])).rows[0];
      if(!invite) fail(404,"INVITATION_NOT_FOUND","Приглашение не найдено");
      if(waveEnabled && !(await settle(c,invite.corporation_id))) fail(409,"COMPANY_UNAVAILABLE","Компания недоступна");
      await c.query('SELECT id FROM players WHERE id=$1 FOR UPDATE',[player.id]);
      const current=await membership(c,player.id);
      if(invite.status==='ACCEPTED' && current?.corporation_id===invite.corporation_id) return invite.corporation_id;
      if(invite.status!=='PENDING'||new Date(invite.expires_at)<=new Date()) fail(404,"INVITATION_NOT_FOUND","Приглашение недействительно");
      if(current) fail(409,"ALREADY_IN_CORPORATION","Игрок уже состоит в корпорации");
      const corp=(await c.query("SELECT member_limit FROM corporations WHERE id=$1 AND status='ACTIVE' FOR UPDATE",[invite.corporation_id])).rows[0];
      if(!corp) fail(409,"COMPANY_UNAVAILABLE","Компания недоступна");
      const count=Number((await c.query("SELECT count(*) FROM corporation_memberships WHERE corporation_id=$1 AND status='ACTIVE'",[invite.corporation_id])).rows[0].count);
      if(count>=corp.member_limit) fail(409,"MEMBER_LIMIT","В корпорации нет мест");
      await c.query("INSERT INTO corporation_memberships(id,corporation_id,player_id,role) VALUES($1,$2,$3,'MEMBER')",[randomUUID(),invite.corporation_id,player.id]);
      await c.query("UPDATE corporation_invitations SET status='ACCEPTED' WHERE id=$1",[invite.id]);
      return invite.corporation_id;
    });
    broadcast(await corporationPlayerIds(pool,corpId),"corporation",{action:"member_joined"});
    return json(res,200,{ok:true});
  }
  match = path.match(/^\/api\/v1\/corporations\/invitations\/([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})\/(decline|cancel)$/);
  if(match&&method==="POST"){const action=match[2];const row=await tx(async(c)=>{const invite=(await c.query("SELECT * FROM corporation_invitations WHERE id=$1 AND status='PENDING' FOR UPDATE",[match[1]])).rows[0];if(!invite)fail(404,"INVITATION_NOT_FOUND","Приглашение не найдено");if(action==="decline"&&invite.target_player_id!==player.id)fail(403,"FORBIDDEN","Отклонить приглашение может адресат");if(action==="cancel"){const m=await managementMembership(c,player.id);const acting=waveEnabled && m && (await waveMember(c,m.corporation_id,player.id))?.actingDirector;if(!m||m.corporation_id!==invite.corporation_id||(!acting&&!["OWNER","DEPUTY","OFFICER"].includes(m.role)))fail(403,"FORBIDDEN","Отменить приглашение может руководство корпорации");}return(await c.query("UPDATE corporation_invitations SET status=$2 WHERE id=$1 RETURNING *",[invite.id,action==="decline"?"DECLINED":"CANCELLED"])).rows[0];});return json(res,200,row);}
  match=path.match(/^\/api\/v1\/corporations\/me\/members\/([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})$/);
  if(match&&method==="PATCH") {
    const data=await body(req);
    const result=await tx(async c=>{
      const actor=await managementMembership(c,player.id);
      if(!actor || !["OWNER","DEPUTY"].includes(actor.role)) fail(403,"FORBIDDEN","Нужны полномочия директора или заместителя");
      const target=(await c.query("SELECT * FROM corporation_memberships WHERE player_id=$1 AND corporation_id=$2 AND status='ACTIVE' FOR UPDATE",[match[1],actor.corporation_id])).rows[0];
      if(!target) fail(404,"MEMBER_NOT_FOUND","Участник не найден");
      const action=String(data.action||"ROLE").toUpperCase(), role=String(data.role||"").toUpperCase();
      if(actor.role==="DEPUTY" && (action==="TRANSFER_OWNER" || ["OWNER","DEPUTY"].includes(target.role) || role==="DEPUTY"))
        fail(403,"DIRECTOR_REQUIRED","Назначение и снятие заместителя и передача должности директора доступны только директору");
      if(action==="TRANSFER_OWNER") {
        if(target.player_id===player.id) fail(409,"ALREADY_OWNER","Участник уже директор");
        await c.query("UPDATE corporation_memberships SET role='MEMBER' WHERE id=$1",[actor.id]);
        await c.query("UPDATE corporation_memberships SET role='OWNER' WHERE id=$1",[target.id]);
      } else if(action==="REMOVE") {
        if(target.role==="OWNER") fail(409,"OWNER_REQUIRED","Сначала передайте должность директора");
        await c.query("UPDATE corporation_memberships SET status='LEFT',left_at=now() WHERE id=$1",[target.id]);
        await cancelMemberTraining(c,target,'Участник вышел. Резерв освобождён.');
      } else if(action==="ROLE") {
        if(!["MEMBER","OFFICER",...(waveEnabled?["DEPUTY"]:[])].includes(role)) fail(400,"INVALID_ROLE","Недопустимая роль");
        if(target.role==="OWNER") fail(409,"OWNER_REQUIRED","Директора нельзя понизить без передачи должности");
        if(role==="DEPUTY" && target.role!==role) {
          const count=await c.query("SELECT count(*)::int AS n FROM corporation_memberships WHERE corporation_id=$1 AND status='ACTIVE' AND role='DEPUTY'",[actor.corporation_id]);
          if(count.rows[0].n>=2) fail(409,"DEPUTY_LIMIT","У компании уже два заместителя");
        }
        await c.query("UPDATE corporation_memberships SET role=$2 WHERE id=$1",[target.id,role]);
      } else fail(400,"INVALID_ACTION","Неизвестное кадровое действие");
      await audit(c,player.id,"CORPORATION_MEMBER_CHANGED","corporation",actor.corporation_id,{targetPlayerId:target.player_id,action,role:data.role,reason:String(data.reason||"").slice(0,500)});
      return {ok:true,corporationId:actor.corporation_id};
    });
    broadcast([...await corporationPlayerIds(pool,result.corporationId),match[1]],"corporation",result);
    return json(res,200,result);
  }
  if(path==="/api/v1/corporations/me/leave"&&method==="POST") {
    const data=await body(req);
    const quoted=waveEnabled && Object.keys(data).length>0;
    const choice=quoted?data.choice:'keep';
    const memberId=quoted?uuid(data.membershipId,'membershipId'):null;
    const requestId=quoted?uuid(data.requestId,'requestId'):null;
    if(quoted && (!['keep','sell','company_sale'].includes(choice) || !Number.isSafeInteger(data.units) || data.units<0 ||
      (choice!=='keep' && !data.units))) fail(400,'INVALID_DISPOSAL','Проверьте выбранное действие и количество данных');
    const result=await tx(async c=>{
      if(quoted) {
        await c.query('SELECT singleton FROM wave1_training_target WHERE singleton FOR UPDATE');
        const prior=(await c.query('SELECT * FROM wave1_departures WHERE player_id=$1 AND request_id=$2',[player.id,requestId])).rows[0];
        if(prior) {
          if(prior.membership_id!==memberId || prior.choice!==choice || prior.expected_units!==data.units)
            fail(409,'REQUEST_CONFLICT','Этот запрос уже использован для другого выхода');
          return prior.result;
        }
      }
      const m=await managementMembership(c,player.id);
      if(!m) fail(404,"MEMBERSHIP_NOT_FOUND","Игрок не состоит в корпорации");
      if(quoted && memberId!==m.id) fail(409,'MEMBERSHIP_CHANGED','Членство изменилось. Откройте окно выхода заново.');
      if(m.role==="OWNER"&&!waveEnabled) fail(409,"OWNER_TRANSFER_REQUIRED","Сначала передайте роль OWNER");
      if(choice!=='keep') fail(409,'PERSONAL_DATA_RETIRED','Данные остаются у компании. Обновите страницу для выхода.');
      const sale=null;
      await c.query("UPDATE corporation_memberships SET status='LEFT',left_at=now() WHERE id=$1",[m.id]);
      await cancelMemberTraining(c,m,'Участник вышел. Резерв освобождён.');
      await audit(c,player.id,"CORPORATION_LEFT","corporation",m.corporation_id,{choice,sale});
      const result={ok:true,corporationId:m.corporation_id,...(quoted?{choice,sale}:{})};
      if(quoted) await c.query('INSERT INTO wave1_departures(membership_id,player_id,request_id,choice,expected_units,result) VALUES($1,$2,$3,$4,$5,$6)',
        [m.id,player.id,requestId,choice,data.units,result]);
      return result;
    });
    broadcast(await corporationPlayerIds(pool,result.corporationId),"corporation",{ok:true,corporationId:result.corporationId});
    return json(res,200,result);
  }
  if(path==="/api/v1/corporations/proposals"&&method==="POST"){const data=await body(req),type=String(data.proposalType||"").toUpperCase();if(!["CORPORATION_UPGRADE","SERVER_UPGRADE"].includes(type))fail(400,"INVALID_PROPOSAL","Неизвестный тип предложения");const result=await tx(async c=>{const m=await membership(c,player.id);if(!m)fail(409,"CORPORATION_REQUIRED","Нет корпорации");let targetNodeId=null,payload={};if(type==="SERVER_UPGRADE"){targetNodeId=uuid(data.targetNodeId,"targetNodeId");const node=(await c.query("SELECT id FROM nodes WHERE id=$1 AND corporation_id=$2 AND status='AVAILABLE'",[targetNodeId,m.corporation_id])).rows[0];if(!node)fail(404,"NODE_NOT_FOUND","Сервер не найден");const upgradeType=String(data.upgradeType||"firewall").toLowerCase();if(!UPGRADE_TYPES.includes(upgradeType))fail(400,"INVALID_UPGRADE","Неизвестная ветвь");payload={upgradeType};}const row=(await c.query("INSERT INTO corporation_proposals(id,corporation_id,proposed_by_player_id,proposal_type,target_node_id,payload) VALUES($1,$2,$3,$4,$5,$6) RETURNING *",[randomUUID(),m.corporation_id,player.id,type,targetNodeId,payload])).rows[0];await audit(c,player.id,"CORPORATION_PROPOSAL_CREATED","corporation",m.corporation_id,{proposalId:row.id,type});return row;});broadcast(await corporationPlayerIds(pool,result.corporation_id),"corporation",result);return json(res,201,result);}
  match=path.match(/^\/api\/v1\/corporations\/proposals\/([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})\/(approve|reject|cancel)$/);if(match&&method==="POST"){const data=await body(req),action=match[2];const result=await tx(async c=>{const m=await membership(c,player.id,true),proposal=(await c.query("SELECT * FROM corporation_proposals WHERE id=$1 AND status='PENDING' FOR UPDATE",[match[1]])).rows[0];if(!m||!proposal||proposal.corporation_id!==m.corporation_id)fail(404,"PROPOSAL_NOT_FOUND","Предложение не найдено");if(action==="cancel"&&proposal.proposed_by_player_id!==player.id)fail(403,"FORBIDDEN","Отменить может автор");if(action!=="cancel"&&!["OWNER","OFFICER"].includes(m.role))fail(403,"FORBIDDEN","Решение принимает руководство");if(action==="approve"){if(proposal.proposal_type==="CORPORATION_UPGRADE"){if(m.level>=10)fail(409,"MAX_LEVEL","Максимальный уровень");const price=m.level*1500;if(BigInt(m.credits)<BigInt(price))fail(409,"NOT_ENOUGH_CREDITS","Недостаточно средств");const updated=(await c.query("UPDATE corporations SET credits=credits-$2,level=level+1,member_limit=least(50,member_limit+2),server_slot_limit=least(20,server_slot_limit+1) WHERE id=$1 RETURNING *",[m.corporation_id,price])).rows[0];await economyEntry(c,m.corporation_id,player.id,"CORPORATION_UPGRADE",-price,m.corporation_id,`proposal:${proposal.id}`,{level:updated.level});}else{const node=(await c.query("SELECT * FROM nodes WHERE id=$1 AND corporation_id=$2 FOR UPDATE",[proposal.target_node_id,m.corporation_id])).rows[0],type=proposal.payload.upgradeType,upgrades=normalizeUpgrades(node?.upgrades);if(!node||!UPGRADE_TYPES.includes(type))fail(409,"UPGRADE_UNAVAILABLE","Улучшение недоступно");const price=(upgrades[type]+1)*700;if(BigInt(m.credits)<BigInt(price))fail(409,"NOT_ENOUGH_CREDITS","Недостаточно средств");upgrades[type]++;const rating=difficultyRating({...node,upgrades});await c.query("UPDATE corporations SET credits=credits-$2 WHERE id=$1",[m.corporation_id,price]);await c.query("UPDATE nodes SET upgrades=$2,difficulty_rating=$3,difficulty=$4 WHERE id=$1",[node.id,upgrades,rating,difficultyTier(rating)]);await economyEntry(c,m.corporation_id,player.id,"SERVER_UPGRADE",-price,node.id,`proposal:${proposal.id}`,{upgradeType:type,level:upgrades[type]});await payServerWork(c,m.corporation_id,proposal.proposed_by_player_id,"upgrade",node.id,proposal.id,fail,economyEntry);}}const status=action==="approve"?"APPROVED":action==="reject"?"REJECTED":"CANCELLED";const row=(await c.query("UPDATE corporation_proposals SET status=$2,decided_by_player_id=$3,reason=$4,decided_at=now() WHERE id=$1 RETURNING *",[proposal.id,status,player.id,String(data.reason||"").slice(0,500)])).rows[0];await audit(c,player.id,"CORPORATION_PROPOSAL_DECIDED","corporation",m.corporation_id,{proposalId:row.id,status});return row;});broadcast(await corporationPlayerIds(pool,result.corporation_id),"corporation",result);return json(res,200,result);}
  if(path==="/api/v1/node-templates"&&method==="GET")return json(res,200,playerServerTemplates);
  if (path === "/api/v1/corporations/upgrade" && method === "POST") { const data=await body(req);const result = await tx(async (c) => { const m = await membership(c, player.id, true); if (!m || m.role !== "OWNER") fail(403, "FORBIDDEN", "Улучшать корпорацию может владелец"); if (m.level >= 10) fail(409, "MAX_LEVEL", "Максимальный уровень"); const price = m.level * 1500; if (BigInt(m.credits) < BigInt(price)) fail(409, "NOT_ENOUGH_CREDITS", "Недостаточно средств");const updated=(await c.query("UPDATE corporations SET credits=credits-$2,level=level+1,member_limit=LEAST(50,member_limit+2),server_slot_limit=LEAST(20,server_slot_limit+1) WHERE id=$1 RETURNING *", [m.corporation_id, price])).rows[0];await economyEntry(c,m.corporation_id,player.id,"CORPORATION_UPGRADE",-price,m.corporation_id,String(data.idempotencyKey||`corp-upgrade:${m.corporation_id}:${updated.level}`),{level:updated.level});return updated; });broadcast(await corporationPlayerIds(pool,result.id),"corporation",result);return json(res, 200, result); }
  if (path === "/api/v1/nodes" && method === "POST") { const data = await body(req); const result = await tx(async (c) => { const m = await membership(c, player.id, true); if (!m) fail(409, "CORPORATION_REQUIRED", "Сначала вступите в корпорацию");if(!["OWNER","OFFICER"].includes(m.role))fail(403,"FORBIDDEN","Покупать сервер может OWNER или OFFICER"); const count = Number((await c.query("SELECT count(*) FROM nodes WHERE corporation_id=$1 AND status='AVAILABLE'", [m.corporation_id])).rows[0].count); if (count >= m.server_slot_limit) fail(409, "SERVER_LIMIT", "Достигнут лимит серверов");const template=playerServerTemplates.find((x)=>x.code===String(data.templateCode||"EDGE").toUpperCase());if(!template)fail(400,"TEMPLATE_NOT_FOUND","Шаблон сервера не найден"); const price = template.price+count*250; if (BigInt(m.credits) < BigInt(price)) fail(409, "NOT_ENOUGH_CREDITS", "Недостаточно средств"); const gateway = (await c.query("SELECT id FROM nodes WHERE corporation_id=$1 AND is_gateway=true AND status='AVAILABLE' ORDER BY created_at LIMIT 1", [m.corporation_id])).rows[0]; await c.query("UPDATE corporations SET credits=credits-$2 WHERE id=$1", [m.corporation_id, price]);const id=randomUUID();const name=text(data.name,"name");const node=(await c.query(`INSERT INTO nodes(id,corporation_id,owner_type,name,server_type,difficulty,difficulty_rating,loot,parent_node_id,visibility,vfs) VALUES($1,$2,'PLAYER',$3,$4,$5,$6,$7,$8,$9,$10) RETURNING *`, [id,m.corporation_id,name,template.serverType,template.baseDifficulty,template.baseDifficulty*20,{credits:100},gateway?.id||null,gateway?"BEHIND_GATEWAY":"PUBLIC",defaultVfs({name,server_type:template.serverType})])).rows[0];await economyEntry(c,m.corporation_id,player.id,"SERVER_PURCHASE",-price,id,String(data.idempotencyKey||`server-purchase:${id}`),{templateCode:template.code});await payServerWork(c,m.corporation_id,player.id,"purchase",id,id,fail,economyEntry);return node; });broadcast(await corporationPlayerIds(pool,result.corporation_id),"corporation",result);return json(res, 201, result); }
  match = path.match(/^\/api\/v1\/nodes\/([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})\/upgrade$/);
  if (match && method === "POST") { const data=await body(req);const result = await tx(async (c) => { const m = await membership(c, player.id, true); if (!m) fail(409, "CORPORATION_REQUIRED", "Нет корпорации");if(!["OWNER","OFFICER"].includes(m.role))fail(403,"FORBIDDEN","Улучшать сервер может OWNER или OFFICER"); const node = (await c.query("SELECT * FROM nodes WHERE id=$1 AND corporation_id=$2 FOR UPDATE", [match[1], m.corporation_id])).rows[0]; if (!node) fail(404, "NODE_NOT_FOUND", "Сервер не найден");const type=String(data.upgradeType||"firewall").toLowerCase();if(!UPGRADE_TYPES.includes(type))fail(400,"INVALID_UPGRADE","Неизвестная ветвь улучшения");const upgrades=normalizeUpgrades(node.upgrades); const price = (upgrades[type]+1)*700; if (BigInt(m.credits) < BigInt(price)) fail(409, "NOT_ENOUGH_CREDITS", "Недостаточно средств");upgrades[type]+=1;const rating=difficultyRating({...node,upgrades});const tier=difficultyTier(rating); await c.query("UPDATE corporations SET credits=credits-$2 WHERE id=$1", [m.corporation_id, price]);const updated=(await c.query("UPDATE nodes SET upgrades=$2,difficulty_rating=$3,difficulty=$4 WHERE id=$1 RETURNING *",[node.id,upgrades,rating,tier])).rows[0];await economyEntry(c,m.corporation_id,player.id,"SERVER_UPGRADE",-price,node.id,String(data.idempotencyKey||`server-upgrade:${node.id}:${type}:${upgrades[type]}`),{upgradeType:type,level:upgrades[type],difficultyRating:rating});await payServerWork(c,m.corporation_id,player.id,"upgrade",node.id,node.id+":"+type+":"+upgrades[type],fail,economyEntry);return updated; });broadcast(await corporationPlayerIds(pool,result.corporation_id),"corporation",result);return json(res, 200, result); }
  match=path.match(/^\/api\/v1\/nodes\/([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})\/(archive|sell)$/);
  if(match&&method==="POST"){const action=match[2];const result=await tx(async(c)=>{const m=await membership(c,player.id,true);if(!m||!["OWNER","OFFICER"].includes(m.role))fail(403,"FORBIDDEN","Управлять сервером может OWNER или OFFICER");const node=(await c.query("SELECT * FROM nodes WHERE id=$1 AND corporation_id=$2 AND owner_type='PLAYER' FOR UPDATE",[match[1],m.corporation_id])).rows[0];if(!node)fail(404,"NODE_NOT_FOUND","Сервер не найден");if(node.is_gateway)fail(409,"GATEWAY_PROTECTED","Пограничный шлюз нельзя архивировать или продать");const active=Number((await c.query("SELECT count(*) FROM incidents WHERE target_node_id=$1 AND finished_at IS NULL",[node.id])).rows[0].count);if(active)fail(409,"NODE_UNDER_ATTACK","Сначала завершите активные атаки");if(action==="archive"){const row=(await c.query("UPDATE nodes SET status='ARCHIVED' WHERE id=$1 RETURNING *",[node.id])).rows[0];await audit(c,player.id,"SERVER_ARCHIVED","node",node.id,{reason:String((await body(req)).reason||"").slice(0,500)});return row;}if(node.status!=="ARCHIVED")fail(409,"ARCHIVE_REQUIRED","Перед продажей архивируйте сервер");const levels=Object.values(normalizeUpgrades(node.upgrades)).reduce((sum,value)=>sum+value,0),refund=300+levels*175;await c.query("UPDATE corporations SET credits=credits+$2 WHERE id=$1",[m.corporation_id,refund]);const row=(await c.query("UPDATE nodes SET status='SOLD' WHERE id=$1 RETURNING *",[node.id])).rows[0];await economyEntry(c,m.corporation_id,player.id,"SERVER_SALE",refund,node.id,`server-sale:${node.id}`,{refund});return row;});broadcast(await corporationPlayerIds(pool,result.corporation_id),"corporation",result);return json(res,200,result);}
  if(path==="/api/v1/watchlist"&&method==="GET"){const m=await membership(pool,player.id);return json(res,200,m?(await pool.query("SELECT * FROM watchlist_entries WHERE corporation_id=$1 AND (expires_at IS NULL OR expires_at>now()) ORDER BY created_at DESC",[m.corporation_id])).rows:[]);}
  if(path==="/api/v1/watchlist"&&method==="POST"){const data=await body(req);const m=await membership(pool,player.id);if(!m)fail(409,"CORPORATION_REQUIRED","Нет корпорации");const signature=text(data.signature,"signature",128).toUpperCase();const row=(await pool.query(`INSERT INTO watchlist_entries(id,corporation_id,signature,attacker_hint,quality,expires_at,created_by_player_id) VALUES($1,$2,$3,$4,$5,now()+interval '7 days',$6) ON CONFLICT(corporation_id,signature) DO UPDATE SET attacker_hint=excluded.attacker_hint,quality=greatest(watchlist_entries.quality,excluded.quality),expires_at=excluded.expires_at RETURNING *`,[randomUUID(),m.corporation_id,signature,String(data.attackerHint||"").slice(0,128),integer(data.quality||1,"quality",1,5),player.id])).rows[0];broadcast(await corporationPlayerIds(pool,m.corporation_id),"watchlist",row);return json(res,201,row);}
  match=path.match(/^\/api\/v1\/watchlist\/([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})$/);if(match&&method==="DELETE"){const m=await membership(pool,player.id);if(!m||!["OWNER","OFFICER"].includes(m.role))fail(403,"FORBIDDEN","Удалять записи может руководство корпорации");await pool.query("DELETE FROM watchlist_entries WHERE id=$1 AND corporation_id=$2",[match[1],m.corporation_id]);return json(res,200,{ok:true});}
  if(path==="/api/v1/profile/catalog"&&method==="GET")return json(res,200,ITEM_CATALOG);
  if(path==="/api/v1/profile/specialization"&&method==="PATCH"){const data=await body(req),specialization=String(data.specialization||"").toUpperCase();if(!["BALANCED","ATTACKER","DEFENDER","ENGINEER"].includes(specialization))fail(400,"INVALID_SPECIALIZATION","Неизвестная специализация");const result=await tx(async(c)=>{const price=player.specialization===specialization?0:500;if(price){const paid=(await c.query("UPDATE players SET personal_credits=personal_credits-$2,specialization=$3 WHERE id=$1 AND personal_credits>=$2 RETURNING id,specialization,personal_credits",[player.id,price,specialization])).rows[0];if(!paid)fail(409,"NOT_ENOUGH_CREDITS","Для смены специализации нужно 500 личных кредитов");await audit(c,player.id,"SPECIALIZATION_CHANGED","player",player.id,{specialization,price});return paid;}return(await c.query("SELECT id,specialization,personal_credits FROM players WHERE id=$1",[player.id])).rows[0];});return json(res,200,result);}
  if(path==="/api/v1/profile/requests"&&method==="POST"){
    const activeSession=await currentGameSession();if(activeSession&&!activeSession.purchases_open)fail(403,"PURCHASES_FROZEN","Покупки временно остановлены организатором");
    const data=await body(req);const kind=String(data.kind||"").toLowerCase();const item=findCatalogItem(kind,data.itemCode);
    if(!item)fail(404,"ITEM_NOT_FOUND","Предмет отсутствует в каталоге");
    const funding=String(data.fundingType||"PERSONAL").toUpperCase();if(!["PERSONAL","CORPORATION"].includes(funding))fail(400,"INVALID_FUNDING","Неизвестный источник средств");
    const result=await tx(async(c)=>{const m=await membership(c,player.id,true);const duplicate=(await c.query("SELECT 1 FROM approval_requests WHERE player_id=$1 AND item_code=$2 AND status IN ('PENDING_CORPORATE','PENDING_OPERATOR') UNION ALL SELECT 1 FROM player_items WHERE player_id=$1 AND item_code=$2 AND status<>'REVOKED' LIMIT 1",[player.id,item.code])).rows[0];if(duplicate)fail(409,"ITEM_ALREADY_REQUESTED","Предмет уже есть или ожидает решения");let status="PENDING_OPERATOR",reserved=false;
      if(funding==="PERSONAL"){
        const paid=(await c.query("UPDATE players SET personal_credits=personal_credits-$2 WHERE id=$1 AND personal_credits>=$2 RETURNING id",[player.id,item.credits])).rows[0];
        if(!paid)fail(409,"NOT_ENOUGH_CREDITS","Недостаточно личных кредитов");await changeResources(c,"PLAYER",player.id,item.resources,-1);reserved=true;
      }else{
        if(!m)fail(409,"CORPORATION_REQUIRED","Нет корпорации");
        if(["OWNER","OFFICER"].includes(m.role)){if(BigInt(m.credits)<BigInt(item.credits))fail(409,"NOT_ENOUGH_CREDITS","Недостаточно кредитов корпорации");await c.query("UPDATE corporations SET credits=credits-$2 WHERE id=$1",[m.corporation_id,item.credits]);await changeResources(c,"CORPORATION",m.corporation_id,item.resources,-1);reserved=true;}else status="PENDING_CORPORATE";
      }
      const row=(await c.query("INSERT INTO approval_requests(id,player_id,corporation_id,request_type,item_code,cost_credits,cost_resources,status,funding_type,reserved) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING *",[randomUUID(),player.id,m?.corporation_id||null,kind==="implants"?"IMPLANT_PURCHASE":"SCRIPT_CRAFT",item.code,item.credits,item.resources,status,funding,reserved])).rows[0];
      await audit(c,player.id,"ITEM_REQUESTED","approval_request",row.id,{kind,itemCode:item.code,funding});return row;
    });return json(res,201,result);
  }
  match=path.match(/^\/api\/v1\/corporations\/approval-requests\/([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})\/(approve|reject)$/);if(match&&method==="POST"){const data=await body(req);const decision=match[2];const result=await tx(async(c)=>{const m=await membership(c,player.id,true);if(!m||!["OWNER","OFFICER"].includes(m.role))fail(403,"FORBIDDEN","Требуется OWNER или OFFICER");const request=(await c.query("SELECT * FROM approval_requests WHERE id=$1 AND corporation_id=$2 AND status='PENDING_CORPORATE' FOR UPDATE",[match[1],m.corporation_id])).rows[0];if(!request)fail(404,"REQUEST_NOT_FOUND","Заявка не найдена");if(decision==="reject"){await c.query("UPDATE approval_requests SET status='REJECTED',reason=$2,approved_by_player_id=$3,decided_at=now() WHERE id=$1",[request.id,text(data.reason||"Отклонено корпорацией","reason",500),player.id]);return{requestId:request.id,playerId:request.player_id,status:"REJECTED"};}if(BigInt(m.credits)<BigInt(request.cost_credits))fail(409,"NOT_ENOUGH_CREDITS","Недостаточно кредитов корпорации");await c.query("UPDATE corporations SET credits=credits-$2 WHERE id=$1",[m.corporation_id,request.cost_credits]);await changeResources(c,"CORPORATION",m.corporation_id,request.cost_resources,-1);await c.query("UPDATE approval_requests SET status='PENDING_OPERATOR',reserved=true,approved_by_player_id=$2 WHERE id=$1",[request.id,player.id]);return{requestId:request.id,playerId:request.player_id,status:"PENDING_OPERATOR"};});broadcast([result.playerId],"approval",result);return json(res,200,result);}
  match=path.match(/^\/api\/v1\/profile\/items\/([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})\/(equip|unequip)$/);if(match&&method==="POST"){const action=match[2];const result=await tx(async(c)=>{const item=(await c.query("SELECT * FROM player_items WHERE id=$1 AND player_id=$2 AND status<>'REVOKED' FOR UPDATE",[match[1],player.id])).rows[0];if(!item)fail(404,"ITEM_NOT_FOUND","Предмет не найден");if(action==="equip"&&item.item_kind==="IMPLANT"){const load=Number(item.metadata?.load||0);const used=Number((await c.query("SELECT coalesce(sum((metadata->>'load')::int),0) used FROM player_items WHERE player_id=$1 AND item_kind='IMPLANT' AND status='EQUIPPED' AND id<>$2",[player.id,item.id])).rows[0].used);if(used+load>Number(player.cyber_capacity||10))fail(409,"CYBER_CAPACITY","Превышена кибернагрузка");await c.query("UPDATE player_items SET status='OWNED' WHERE player_id=$1 AND slot=$2 AND status='EQUIPPED'",[player.id,item.slot]);}return(await c.query("UPDATE player_items SET status=$2 WHERE id=$1 RETURNING *",[item.id,action==="equip"?"EQUIPPED":"OWNED"])).rows[0];});return json(res,200,result);}
  match=path.match(/^\/api\/v1\/profile\/items\/([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})\/recharge$/);if(match&&method==="POST"){const result=await tx(async c=>{const item=(await c.query("SELECT * FROM player_items WHERE id=$1 AND player_id=$2 AND item_kind='SCRIPT' AND status<>'REVOKED' FOR UPDATE",[match[1],player.id])).rows[0];if(!item)fail(404,"ITEM_NOT_FOUND","Скрипт не найден");const maximum=Number(item.metadata?.charges||1);if(Number(item.charges)>=maximum)fail(409,"CHARGES_FULL","Заряды уже полные");const paid=(await c.query("UPDATE players SET personal_credits=personal_credits-200 WHERE id=$1 AND personal_credits>=200 RETURNING id",[player.id])).rows[0];if(!paid)fail(409,"NOT_ENOUGH_CREDITS","Для перезарядки нужно 200 личных кредитов");await changeResources(c,"PLAYER",player.id,{DATA_FRAGMENT:1},-1);const row=(await c.query("UPDATE player_items SET charges=$2,heat=0,cooldown_until=NULL WHERE id=$1 RETURNING *",[item.id,maximum])).rows[0];await audit(c,player.id,"SCRIPT_RECHARGED","player_item",item.id,{credits:200,resource:"DATA_FRAGMENT"});return row;});return json(res,200,result);}
  match=path.match(/^\/api\/v1\/incidents\/([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})\/scripts\/([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})\/use$/);if(match&&method==="POST"){const result=await tx(async c=>{const incident=(await c.query("SELECT * FROM incidents WHERE id=$1 AND finished_at IS NULL FOR UPDATE",[match[1]])).rows[0];if(!incident)fail(404,"INCIDENT_NOT_FOUND","Инцидент не найден");const role=incident.attacker_id===player.id?"ATTACKER":incident.defender_id===player.id?"DEFENDER":null;if(!role)fail(403,"NOT_PARTICIPANT","Игрок не участвует в инциденте");const item=(await c.query("SELECT * FROM player_items WHERE id=$1 AND player_id=$2 AND item_kind='SCRIPT' AND status='EQUIPPED' AND charges>0 AND (cooldown_until IS NULL OR cooldown_until<=now()) FOR UPDATE",[match[2],player.id])).rows[0];if(!item||item.metadata?.role!==role)fail(409,"SCRIPT_UNAVAILABLE","Скрипт недоступен, разряжен или охлаждается");const delta=Math.max(5,Math.round(12-Number(item.metadata?.heat||0))),effect=item.metadata?.effect||{};let attackDelta=role==="ATTACKER"?delta:0,defenseDelta=role==="DEFENDER"?delta:0;if(effect.removeDefense)defenseDelta-=10*Number(effect.removeDefense);if(effect.blockAction)attackDelta-=10*Number(effect.blockAction);if(effect.rollbackProgress)attackDelta-=20*Number(effect.rollbackProgress);const updated=(await c.query("UPDATE incidents SET attack_progress=greatest(0,least(100,attack_progress+$2)),defense_progress=greatest(0,least(100,defense_progress+$3)) WHERE id=$1 RETURNING *",[incident.id,attackDelta,defenseDelta])).rows[0],heat=Number(item.metadata?.heat||1);await c.query("UPDATE player_items SET charges=charges-1,heat=heat+$2,last_used_at=now(),cooldown_until=now()+(($3)::text||' seconds')::interval WHERE id=$1",[item.id,heat,10+heat*3]);await recordAction(c,incident.id,player.id,role,"USE_SCRIPT",{itemCode:item.item_code},{success:true,attackDelta,defenseDelta});return{incident:updated,itemCode:item.item_code,attackDelta,defenseDelta};});await broadcastIncident(result);return json(res,200,result);}
  if(path==="/api/v1/cli"&&method==="POST"){const data=await body(req);let parsed;try{parsed=parseCli(data.input);}catch(error){fail(400,error.code||"CLI_INVALID",error.message);}const m=await membership(pool,player.id);const command=parsed.command,args=parsed.args;let output=[],action=null,nextPath=String(data.currentPath||"/");if(command==="help")output=[`Команды: ${CLI_COMMANDS.join(", ")}`];else if(command==="whoami")output=[`${player.display_name} · ${m?.role||"без корпорации"}`];else if(command==="status")output=[`Сессия: ${(await currentGameSession())?.status||"UNKNOWN"}`,`SSE: ${(await sharedRequest('connections', {playerId:player.id}))?"ONLINE":"CONNECTING"}`];else if(command==="corporation")output=m?[`${m.corporation_name} · ${m.role} · ${m.credits} cr`]:["Корпорация не выбрана"];else if(command==="nodes")output=(await state(player)).nodes.map((n)=>`${n.id} ${n.name} [${n.server_type}] T${n.difficulty}`);else if(command==="incidents")output=(await state(player)).incidents.filter((i)=>!i.finished_at).map((i)=>`${i.id} ${i.state} ${i.target_name}`);else if(command==="focus")action={type:"FOCUS",incidentId:uuid(args[0],"incidentId")};else if(command==="connect")action={type:"ATTACK",targetNodeId:uuid(args[0],"targetNodeId")};else if(command==="respond"||command==="block")action={type:"CLAIM",incidentId:uuid(args[0],"incidentId")};else if(command==="buy_server")action={type:"BUY_SERVER",templateCode:args[0]||"EDGE",name:args.slice(1).join(" ")||"Новый сервер"};else if(command==="upgrade")action={type:"UPGRADE",nodeId:uuid(args[0],"nodeId"),upgradeType:args[1]||"firewall"};else if(command==="watchlist"){if(args[0]==="add")action={type:"WATCHLIST_ADD",signature:args[1]};else output=(await pool.query("SELECT signature,attacker_hint,quality FROM watchlist_entries WHERE corporation_id=$1 ORDER BY created_at DESC",[m?.corporation_id||null])).rows.map((x)=>`${x.signature} Q${x.quality} ${x.attacker_hint||""}`);}else if(["pwd","cd","ls","cat"].includes(command)){const nodeId=String(data.nodeId||args[0]||"");const visible=(await state(player)).nodes.find((n)=>n.id===nodeId);if(!visible)fail(404,"NODE_NOT_FOUND","Выберите доступный узел");const vfs=Object.keys(visible.vfs||{}).length?visible.vfs:defaultVfs(visible);if(command==="pwd")output=[nextPath];if(command==="cd"){nextPath=safeVfsPath(nextPath,args[1]||args[0]||"/");if(vfs[nextPath]?.type!=="directory")fail(400,"VFS_NOT_DIRECTORY","Каталог не найден");output=[nextPath];}if(command==="ls"){const target=safeVfsPath(nextPath,args[1]||args[0]||".");const entry=vfs[target];if(!entry||entry.type!=="directory")fail(404,"VFS_NOT_FOUND","Каталог не найден");output=entry.children||[];}if(command==="cat"){const target=safeVfsPath(nextPath,args[1]||args[0]);const entry=vfs[target];if(!entry||entry.type==="directory")fail(404,"VFS_NOT_FOUND","Файл не найден");output=String(entry.content||"").split("\n");}}else if(command==="clear")action={type:"CLEAR"};else if(command==="exit")action={type:"EXIT"};return json(res,200,{command,args,output,action,currentPath:nextPath});}
  if (path === "/api/v1/incidents" && method === "POST") { const data = await body(req); const targetNodeId=uuid(data.targetNodeId,"targetNodeId"); const incident = await tx(async (c) => {
    const gameSession=await currentGameSession(c,'share');if(gameSession?.status!=="RUNNING")fail(409,"GAME_NOT_RUNNING","Игровая сессия не запущена");const limits=sessionLimits(gameSession),m=await membership(c,player.id,true);if(!m)fail(409,"CORPORATION_REQUIRED","Для атаки нужна корпорация");
    const node=(await c.query(`SELECT n.*,EXISTS(SELECT 1 FROM node_discoveries d WHERE d.corporation_id=$2 AND d.node_id=n.id) discovered FROM nodes n WHERE n.id=$1 AND n.status='AVAILABLE' AND (n.available_at IS NULL OR n.available_at<=now())`,[targetNodeId,m.corporation_id])).rows[0];if(!node||!scheduleAvailable(node.schedule))fail(404,"NODE_NOT_FOUND","Цель недоступна по состоянию или расписанию");if(node.corporation_id===m.corporation_id)fail(409,"OWN_NODE","Нельзя атаковать свой сервер");if(!nodeVisibleToCorporation(node,m.corporation_id,node.discovered))fail(404,"NODE_NOT_DISCOVERED","Сервер ещё не обнаружен. Сначала взломайте пограничный шлюз");
    await lockAttackAdmission(c, player.id, node);
const counts=(await c.query(admissionCountsSql,[player.id,node.id,node.corporation_id])).rows[0];if(counts.player_outgoing>=limits.outgoingPerPlayer)fail(409,"OUTGOING_LIMIT","Достигнут лимит исходящих атак");if(counts.node_incoming>=limits.incomingPerNode)fail(409,"NODE_ATTACK_LIMIT","Достигнут лимит атак на сервер");if(node.spawn_mode==="EXCLUSIVE"&&counts.node_incoming>0)fail(409,"NODE_EXCLUSIVE","Эксклюзивная цель уже занята");if(node.corporation_id&&counts.corporation_incoming>=limits.incomingPerCorporation)fail(409,"CORPORATION_ATTACK_LIMIT","Достигнут лимит атак на корпорацию");if(node.attempts_limit){const attempts=Number((await c.query("SELECT count(*) FROM incidents WHERE attacker_id=$1 AND target_node_id=$2",[player.id,node.id])).rows[0].count);if(attempts>=node.attempts_limit)fail(409,"ATTEMPTS_LIMIT","Лимит попыток исчерпан");}
    const sourceNode=(await c.query("SELECT id,difficulty,upgrades FROM nodes WHERE corporation_id=$1 AND owner_type='PLAYER' AND status='AVAILABLE' ORDER BY is_gateway=false,difficulty DESC LIMIT 1",[m.corporation_id])).rows[0],sourceUpgrades=normalizeUpgrades(sourceNode?.upgrades),targetRating=difficultyRating(node),effectiveRating=Math.max(1,targetRating-sourceUpgrades.compute*3),effectiveTier=difficultyTier(effectiveRating),effects=await equippedEffects(c,player.id),game=createMission(node.server_type,effectiveTier),systemTarget=node.owner_type==="SYSTEM",durationMultiplier=Math.max(.75,Number(effects.attackTimeMultiplier||1)),expiresAt=new Date(Date.now()+(systemTarget?Math.round(game.durationSeconds/durationMultiplier):10)*1000);game.state.modifiers={attacker:effects,effectiveDifficulty:effectiveRating};
    const reward={hackLevel:node.difficulty,credits:hackPayout(node.difficulty).credits,experience:node.loot?.experience??node.difficulty*40,rewardType:node.loot?.rewardType||rewardTypes[node.server_type]||"GAME_REWARD",description:node.loot?.description||"",terminalRequired:node.loot?.terminalRequired===true,components:node.loot?.components||[],serverType:node.server_type,sourceThreat:sourceNode?.difficulty||1};
    const row=(await c.query(`INSERT INTO incidents(id,attacker_id,attacker_corporation_id,defender_corporation_id,target_node_id,state,difficulty_snapshot,reward_snapshot,minigame_type,minigame_state,expires_at,seed,rules_version,balance_version,membership_snapshot,source_node_id) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,'1.11.0','1.11.0',$13,$14) RETURNING *`,[randomUUID(),player.id,m.corporation_id,node.corporation_id,node.id,systemTarget?"MINIGAME":"DEFENDER_ALERTED",effectiveTier,{...reward,difficultyRating:targetRating,effectiveDifficulty:effectiveRating,difficultyTier:effectiveTier,targetUpgrades:normalizeUpgrades(node.upgrades),sourceUpgrades,attackerEffects:effects,terminalRequired:reward.terminalRequired||(systemTarget&&node.difficulty===5)},game.type,game.state,expiresAt,randomBytes(16).toString("hex"),{corporationId:m.corporation_id,role:m.role},sourceNode?.id||null])).rows[0];if(game.type==="CORPORATE_OPERATION")await assignCorporateOperation(c,row);await audit(c,player.id,"INCIDENT_STARTED","incident",row.id,{targetNodeId:node.id,minigameType:game.type,effectiveRating});return row;
  });await broadcastIncident(incident);return json(res,201,incident); }
  match = path.match(/^\/api\/v1\/incidents\/([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})\/claim$/);
  if (match && method === "POST") { const row = await tx(async (c) => { const m=await membership(c,player.id),limits=sessionLimits(await currentGameSession(c));const interactive=Number((await c.query("SELECT count(*) FROM incidents WHERE finished_at IS NULL AND state='MINIGAME' AND (attacker_id=$1 OR defender_id=$1)",[player.id])).rows[0].count);if(interactive>=limits.interactivePerPlayer)fail(409,"INTERACTIVE_LIMIT","Достигнут лимит интерактивных операций");const incident=(await c.query("SELECT i.*,n.server_type FROM incidents i JOIN nodes n ON n.id=i.target_node_id WHERE i.id=$1 FOR UPDATE OF i",[match[1]])).rows[0];if(!incident||incident.finished_at)fail(404,"INCIDENT_NOT_FOUND","Активная атака не найдена");if(!m||m.corporation_id!==incident.defender_corporation_id)fail(403,"NOT_DEFENDER","Эта атака направлена не на вашу корпорацию");if(incident.defender_id&&incident.defender_id!==player.id)fail(409,"ALREADY_CLAIMED","Другой защитник уже принял атаку");if(incident.state!=="DEFENDER_ALERTED"&&!(incident.state==="MINIGAME"&&incident.minigame_state?.aiDefense))fail(409,"DEFENSE_NOT_AVAILABLE","Защита уже началась");const effects=await equippedEffects(c,player.id),game=incident.minigame_type&&Object.keys(incident.minigame_state||{}).length?{type:incident.minigame_type,state:{...incident.minigame_state,aiDefense:false,lastEvent:"Живой защитник принял управление"},durationSeconds:Math.max(70,130-incident.difficulty_snapshot*10)}:createMission(incident.server_type,incident.difficulty_snapshot),durationMultiplier=Math.max(.75,Number(effects.defenseTimeMultiplier||1));game.state.modifiers={...(game.state.modifiers||{}),defender:effects};return(await c.query("UPDATE incidents SET defender_id=$2,state='MINIGAME',minigame_type=$3,minigame_state=$4,expires_at=$5,reward_snapshot=reward_snapshot||$6::jsonb WHERE id=$1 RETURNING *",[incident.id,player.id,game.type,game.state,new Date(Date.now()+Math.round(game.durationSeconds/durationMultiplier)*1000),JSON.stringify({defenderEffects:effects})])).rows[0];});await broadcastIncident(row);return json(res,200,row); }
  match = path.match(/^\/api\/v1\/incidents\/([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})\/abort$/);
  if (match && method === "POST") { const aborted = await tx(async (c) => { const incident = (await c.query("SELECT * FROM incidents WHERE id=$1 FOR UPDATE", [match[1]])).rows[0]; if (!incident || incident.finished_at) fail(404, "INCIDENT_NOT_FOUND", "Активная атака не найдена"); if (incident.attacker_id !== player.id) fail(403, "NOT_ATTACKER", "Прервать атаку может только её инициатор"); const row = (await c.query("UPDATE incidents SET state='ATTACK_ABORTED',winner_role='ABORTED',finished_at=now(),expires_at=NULL WHERE id=$1 RETURNING *", [incident.id])).rows[0]; await recordAction(c, incident.id, player.id, "ATTACKER", "ABORT", {}, { success: true, message: "Атака прервана участником" }); await audit(c, player.id, "INCIDENT_ABORTED", "incident", incident.id, { targetNodeId: incident.target_node_id }); return row; }); await broadcastIncident({ incident: aborted, result: { message: "Атака прервана" } }); return json(res, 200, { incident: aborted, reward: null }); }
  match=path.match(/^\/api\/v1\/incidents\/([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})\/corporate-contribution$/);if(match&&method==="POST"){const result=await tx(async(c)=>{
    const incident=(await c.query("SELECT * FROM incidents WHERE id=$1 AND finished_at IS NULL FOR UPDATE",[match[1]])).rows[0];if(!incident||incident.minigame_type!=="CORPORATE_OPERATION")fail(409,"CORPORATE_OPERATION_INACTIVE","Командная операция не активна");
    const assignment=(await c.query("SELECT * FROM corporate_operation_assignments WHERE incident_id=$1 AND player_id=$2 FOR UPDATE",[incident.id,player.id])).rows[0];if(!assignment)fail(403,"NOT_ASSIGNED","Подзадача игроку не назначена");
    const updatedAssignment=(await c.query("UPDATE corporate_operation_assignments SET contribution=least(100,contribution+20),status=CASE WHEN contribution+20>=100 THEN 'COMPLETE' ELSE 'ACTIVE' END WHERE incident_id=$1 AND player_id=$2 AND subgame_type=$3 RETURNING *",[incident.id,player.id,assignment.subgame_type])).rows[0];
    if(Date.now()-new Date(incident.created_at).getTime()>30000)await c.query(`UPDATE corporate_operation_assignments a SET contribution=least(100,contribution+20),status='AI_ASSISTED' WHERE a.incident_id=$1 AND a.role=$2 AND a.player_id<>$3 AND NOT EXISTS(SELECT 1 FROM player_sessions s WHERE s.player_id=a.player_id AND s.revoked_at IS NULL AND s.expires_at>now() AND s.last_seen_at>now()-interval '2 minutes')`,[incident.id,assignment.role,player.id]);
    const totals=(await c.query("SELECT role,sum(contribution)::int total,count(*)::int participants FROM corporate_operation_assignments WHERE incident_id=$1 GROUP BY role",[incident.id])).rows,side=totals.find(x=>x.role===assignment.role),required=Math.max(100,Math.min(5,Number(side?.participants||1))*60);let reward=null;if(Number(side?.total||0)>=required)reward=await finishIncident(c,incident,assignment.role,player.id);
    await recordAction(c,incident.id,player.id,assignment.role,"CORPORATE_CONTRIBUTION",{subgameType:assignment.subgame_type},{contribution:updatedAssignment.contribution,teamTotal:side?.total,required});return{incident:(await c.query("SELECT * FROM incidents WHERE id=$1",[incident.id])).rows[0],assignment:updatedAssignment,totals,required,reward};
  });await broadcastIncident(result);return json(res,200,result);}
  match = path.match(/^\/api\/v1\/incidents\/([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})\/action$/);
  if (match && method === "POST") { const data = await body(req); const outcome = await tx(async (c) => { const incident = (await c.query("SELECT i.*,n.owner_type FROM incidents i JOIN nodes n ON n.id=i.target_node_id WHERE i.id=$1 FOR UPDATE OF i", [match[1]])).rows[0]; if (!incident || incident.finished_at) fail(404, "INCIDENT_NOT_FOUND", "Активная атака не найдена"); const actionId=data.actionId?String(data.actionId).slice(0,80):null;if(actionId){const cached=(await c.query("SELECT response FROM incident_idempotency WHERE incident_id=$1 AND action_id=$2",[incident.id,actionId])).rows[0];if(cached)return cached.response;} if (incident.state !== "MINIGAME") fail(409, "INCIDENT_NOT_READY", "Ожидается защитник"); if (incident.expires_at && new Date(incident.expires_at) <= new Date()) { const winner = incident.owner_type === "SYSTEM" ? "SYSTEM" : "DEFENDER"; await finishIncident(c, incident, winner, incident.defender_id); return { incident: (await c.query("SELECT * FROM incidents WHERE id=$1", [incident.id])).rows[0], role: winner, reward: null, result: { message: "Время истекло" } }; }
      const game = structuredClone(incident.minigame_state || {}); let role;
      if (player.id === incident.attacker_id) role = "ATTACKER"; else if (player.id === incident.defender_id) role = "DEFENDER"; else fail(403, "NOT_PARTICIPANT", "Игрок не участвует в этой атаке");
      const action = applyMinigameAction(incident, game, role, data); const command = action.command; let result = action.result;
      const { attackWon, defenseWon } = gameOutcome(incident.minigame_type, game);
      const next = attackWon ? nextMissionStage(game, incident.difficulty_snapshot) : null; let updated; let reward = null;
      if (next) {
        const progress = gameProgress(next.type, next.state); const stage = next.state.mission.stages[next.state.mission.currentStage];
        result = { ...result, stageComplete: true, message: `Этап завершён. Следующий: ${stage.title}` };
        updated = (await c.query("UPDATE incidents SET minigame_type=$2,minigame_state=$3,attack_progress=$4,defense_progress=$5,expires_at=$6 WHERE id=$1 RETURNING *", [incident.id, next.type, next.state, progress.attack, progress.defense, new Date(Date.now() + next.durationSeconds * 1000)])).rows[0];if(next.type==="CORPORATE_OPERATION")await assignCorporateOperation(c,updated);
      } else {
        const progress = gameProgress(incident.minigame_type, game);
        updated = (await c.query("UPDATE incidents SET minigame_state=$2,attack_progress=$3,defense_progress=$4 WHERE id=$1 RETURNING *", [incident.id, game, progress.attack, progress.defense])).rows[0];
        if (attackWon) reward = await finishIncident(c, updated, "ATTACKER", incident.attacker_id); else if (defenseWon) reward = await finishIncident(c, updated, incident.owner_type === "SYSTEM" ? "SYSTEM" : "DEFENDER", incident.defender_id);
        if (reward?.metadata?.discoveredNodes?.length) result = { ...result, message: `${result.message}. Открыт внутренний сегмент: ${reward.metadata.discoveredNodes.length} узлов` };
        if (attackWon || defenseWon) updated = (await c.query("SELECT * FROM incidents WHERE id=$1", [incident.id])).rows[0];
      }
      await recordAction(c, incident.id, player.id, role, command, data, result); const response={ incident: updated, role, reward, result };if(actionId)await c.query("INSERT INTO incident_idempotency(incident_id,action_id,response) VALUES($1,$2,$3) ON CONFLICT DO NOTHING",[incident.id,actionId,response]);return response;
    }); await broadcastIncident(outcome); return json(res, 200, outcome); }

  fail(404, "NOT_FOUND", "Маршрут не найден");
}

const mime = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".mjs": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".svg": "image/svg+xml", ".png": "image/png" };
async function staticFile(req, res, url) {
  if (req.method !== "GET" && req.method !== "HEAD") return false;
  const relative = url.pathname === "/" ? "index.html" : decodeURIComponent(url.pathname.slice(1));
  const file = normalize(join(publicDir, relative));
  if (file !== publicDir && !file.startsWith(`${publicDir}${sep}`)) return false;
  if (!existsSync(file) || !(await stat(file)).isFile()) return false;
  const extension = extname(file); const noCache = [".html", ".js", ".mjs", ".css"].includes(extension);
  res.writeHead(200, { ...securityHeaders, "content-type": mime[extension] || "application/octet-stream", "cache-control": noCache ? "no-store" : "private, max-age=3600", "content-disposition": "inline" });
  if (req.method === "HEAD") res.end(); else createReadStream(file).pipe(res);
  return true;
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || "localhost"}`);
  try { if (url.pathname.startsWith("/api/")) await api(req, res, url); else if (!(await staticFile(req, res, url))) json(res, 404, { error: { code: "NOT_FOUND", message: "Страница не найдена" } }); }
  catch (error) { if (!error.status || error.status >= 500) console.error(new Date().toISOString(), error); if (!res.headersSent) { if(error.status===429 && Number.isSafeInteger(error.retryAfter)) res.setHeader('Retry-After',String(error.retryAfter)); json(res, error.status || 500, { error: { code: error.code || "INTERNAL_ERROR", message: error.status ? error.message : "Внутренняя ошибка сервера", ...(error.status===429 && error.retryAfter?{retryAfter:error.retryAfter}:{}) } }); } else res.end(); }
});

// Longer than Traefik's default 90-second idle upstream timeout.
server.keepAliveTimeout = 120000;
server.headersTimeout = 125000;
server.listen(config.port, config.host, () => console.log(`Hack vs Defense worker ${process.pid} listening on ${config.host}:${config.port}`));
let sweepRunning = false;
async function sweepExpiredIncidents() {
  if (sweepRunning || !sweepLeader) return; sweepRunning = true;
  try {
    if (waveEnabled) {
      const due=await pool.query(`SELECT corporation_id FROM wave1_companies LEFT JOIN wave1_training USING(corporation_id) CROSS JOIN wave1_clock
        WHERE least((SELECT min(l.debt_due) FROM wave1_auction_lots l WHERE l.leader=wave1_companies.corporation_id AND debt_status='pending'),
          (SELECT min(d.due_ms) FROM wave1_due_sale_debts d WHERE d.buyer=wave1_companies.corporation_id),
          (SELECT min(o.due_ms) FROM wave1_defense_ops o WHERE o.company=wave1_companies.corporation_id AND o.outcome='pending'),
          (SELECT min(m.cycle_ms) FROM wave1_meter m WHERE m.corporation_id=wave1_companies.corporation_id AND m.running_since IS NOT NULL),CASE WHEN NOT storage_frozen OR auction_state='open' THEN auction_due END,next_bill,(SELECT min(m.due_ms) FROM wave1_meter m WHERE m.corporation_id=wave1_companies.corporation_id AND (m.running_since IS NOT NULL OR (auction_state<>'open' AND m.accrued>=3600000))),CASE WHEN online THEN next_storage ELSE next_bill END,CASE WHEN online THEN (SELECT min(s.next_bill) FROM wave1_support s WHERE s.corporation_id=wave1_companies.corporation_id) END,(state->>'due')::bigint,(state->>'accessUntil')::bigint) <= extract(epoch FROM (clock_timestamp()-epoch))*1000
        ORDER BY next_bill LIMIT 100`);
      for (const row of due.rows) await tx(c=>settle(c,row.corporation_id));
      return;
    }
    const { rows } = await pool.query(`SELECT id FROM incidents WHERE finished_at IS NULL AND (
      (state='MINIGAME' AND expires_at<=now()) OR
      (state='DEFENDER_ALERTED' AND (expires_at<=now() OR (expires_at IS NULL AND created_at<=now()-interval '10 seconds')))
    ) LIMIT 100`);
    for (const item of rows) {
      const outcome = await tx(async (c) => {
        const incident = (await c.query("SELECT i.*,n.owner_type FROM incidents i JOIN nodes n ON n.id=i.target_node_id WHERE i.id=$1 FOR UPDATE OF i", [item.id])).rows[0];
        if (!incident || incident.finished_at) return null;
        if (incident.state === "DEFENDER_ALERTED") {
          const deadlineReached = incident.expires_at ? new Date(incident.expires_at) <= new Date() : new Date(incident.created_at).getTime() + 10000 <= Date.now();
          if (!deadlineReached) return null;
          const durationSeconds = Math.max(70, 130 - incident.difficulty_snapshot * 10);
          const game = { ...(incident.minigame_state || {}), aiDefense: true, lastEvent: "Защитник не подключился — управление принято AI" };
          const activated = (await c.query("UPDATE incidents SET state='MINIGAME',minigame_state=$2,expires_at=$3 WHERE id=$1 AND state='DEFENDER_ALERTED' RETURNING *", [incident.id, game, new Date(Date.now() + durationSeconds * 1000)])).rows[0];
          if (!activated) return null;
          await audit(c, "system-ai", "AI_DEFENSE_ACTIVATED", "incident", incident.id, { reason: "DEFENDER_CLAIM_TIMEOUT" });
          return { incident: activated, reward: null, result: { message: "Защитник не подключился. Включена автоматическая защита" } };
        }
        if (!incident.expires_at || new Date(incident.expires_at) > new Date()) return null;
        const winner = incident.owner_type === "SYSTEM" ? "SYSTEM" : "DEFENDER"; const reward = await finishIncident(c, incident, winner, incident.defender_id);
        return { incident: (await c.query("SELECT * FROM incidents WHERE id=$1", [incident.id])).rows[0], reward, result: { message: "Время мини-игры истекло" } };
      });
      if (outcome) { await broadcastIncident(outcome); }
    }
  } catch (error) { console.error("Incident expiry sweep failed", error); } finally { sweepRunning = false; }
}
const sweepTimer = setInterval(sweepExpiredIncidents, 2000); sweepTimer.unref();
async function shutdown(signal) {
  console.log(`${signal}: shutting down`); clearInterval(sweepTimer);
  for (const connections of streams.values()) for (const response of connections) response.end();
  streams.clear();
  server.close(async () => { await Promise.all([eventWriter.close(), sessionAuthenticator.close()]); await Promise.all([pool.end(), readinessPool.end()]); process.exit(0); });
  setTimeout(() => { server.closeAllConnections(); process.exit(1); }, 10000).unref();
}
process.on("SIGTERM", () => shutdown("SIGTERM")); process.on("SIGINT", () => shutdown("SIGINT"));
