import {randomUUID} from 'node:crypto';
import {waveMember} from './wave1-authority.mjs';
import {revokeRaid,backdoorFleet,raidLoad,spendAction} from './wave1-training.mjs';
import {uuid} from './uuid.mjs';

// Pre-existing sessions can be recognized by their original, immutable expiry.
const activeSessions=`SELECT t.corporation_id AS attacker,t.state,
  coalesce(t.state->>'sessionId',t.state->>'accessUntil') AS session_key
  FROM wave1_training t JOIN wave1_companies a ON a.corporation_id=t.corporation_id AND a.online
  JOIN corporation_memberships m ON m.id::text=t.state->>'owner' AND m.corporation_id=a.corporation_id
  WHERE t.state->>'target'=$1::text AND (t.state->>'accessUntil')::bigint>$2
    AND m.status='ACTIVE' AND m.netrunner`;

export async function defenseView(c,company,now,player=null) {
  const {rows:sessions}=await c.query(`WITH active AS (${activeSessions})
    SELECT d.id FROM wave1_detected_sessions d JOIN active a USING(attacker,session_key)
    WHERE d.company=$1::uuid ORDER BY d.id`,[company,now]);
  const {rows:pending}=await c.query(`SELECT o.id,o.action,coalesce(o.detection,o.backdoor) AS detection,o.due_ms,
      m.player_id=$2 AS mine FROM wave1_defense_ops o JOIN corporation_memberships m ON m.id=o.member
      WHERE o.company=$1 AND o.outcome='pending' ORDER BY o.due_ms,o.id`,[company,player]);
  const {rows:[latest]}=await c.query(`SELECT action,outcome,due_ms FROM wave1_defense_ops
    WHERE company=$1 ORDER BY due_ms DESC,id LIMIT 1`,[company]);
  const {rows:backdoors}=await c.query(`SELECT b.id FROM wave1_backdoors b JOIN wave1_companies v ON v.gateway_id=b.gateway
    WHERE v.corporation_id=$1 AND b.detected AND NOT b.deleted ORDER BY b.id`,[company]);
  return {sessions,backdoors,pending:pending.map(p=>({action:p.action,detection:p.detection,due:Number(p.due_ms),...(p.mine?{cancelId:p.id}:{})})),
    operation:latest?{action:latest.action,outcome:latest.outcome,due:Number(latest.due_ms)}:null};
}

export async function startDefense(c,row,player,cmd,now,meters,raid,fail) {
  const company=row.corporation_id, member=await waveMember(c,company,player);
  if(!member?.netrunner || cmd.gateway!==row.gateway_id)
    fail(403,'DEFENSE_DENIED','Для защиты нужен допуск нетраннера в собственной сети');
  if(cmd.action==='cancel-defense') {
    const id=uuid(cmd.operation,'operation');
    const op=(await c.query('SELECT outcome FROM wave1_defense_ops WHERE id=$1 AND company=$2 AND member=$3 FOR UPDATE',[id,company,member.id])).rows[0];
    if(!op) fail(404,'OPERATION_UNAVAILABLE','Операция недоступна');
    if(op.outcome==='pending') await c.query("UPDATE wave1_defense_ops SET outcome='cancelled' WHERE id=$1",[id]);
    return {id,outcome:op.outcome==='pending'?'cancelled':op.outcome};
  }
  const id=uuid(cmd.requestId,'requestId'), scan=cmd.action==='scan-network';
  const detection=scan?null:uuid(cmd.detection,'detection');
  const {rows:[prior]}=await c.query('SELECT * FROM wave1_defense_ops WHERE id=$1',[id]);
  if(prior) {
    if(prior.member!==member.id || prior.action!==cmd.action || (prior.backdoor??prior.detection)!==detection)
      fail(409,'REQUEST_CONFLICT','Этот запрос уже использован');
    return {id,due:Number(prior.due_ms)};
  }
  const {rows:pending}=await c.query("SELECT action,coalesce(detection,backdoor) AS detection,member FROM wave1_defense_ops WHERE company=$1 AND outcome='pending'",[company]);
  if(pending.some(p=>p.action===cmd.action && p.detection===detection))
    fail(409,'DEFENSE_BUSY','Эта операция уже выполняется');
  const ownRaid=raid.member===member.id && raid.due!==null;
  if(pending.filter(p=>p.member===member.id).length+Number(ownRaid)>=2) fail(409,'DEFENSE_BUSY','Уже выполняются две операции');
  const fleet=await backdoorFleet(c,row,meters,raid);
  if(!row.online || fleet.free-(raid.accessUntil?2:0)-raidLoad(raid.phase)-5*pending.length<5) fail(409,'DEFENSE_POWER','Для защиты нужно 5 свободной мощности');
  const removing=cmd.action==='remove-backdoor';
  if(!scan && !(await defenseView(c,company,now))[removing?'backdoors':'sessions'].some(s=>s.id===detection))
    fail(409,'SESSION_UNAVAILABLE','Обнаруженный сеанс уже недоступен');
  await spendAction(c,player,now,fail,scan?1:2);
  const due=now+(scan?60000:30000);
  await c.query('INSERT INTO wave1_defense_ops(id,company,member,action,detection,due_ms,sequence_id,backdoor) VALUES($1,$2,$3,$4,$5,$6,$7,$8)',
    [id,company,member.id,cmd.action,removing?null:detection,due,randomUUID(),removing?detection:null]);
  return {id,due};
}

export async function finishDefense(c,id,now,ready) {
  const {rows:[op]}=await c.query(`SELECT o.*,m.status,m.netrunner FROM wave1_defense_ops o
    JOIN corporation_memberships m ON m.id=o.member WHERE o.id=$1 AND o.outcome='pending' FOR UPDATE OF o`,[id]);
  if(!op) return;
  let outcome='unavailable';
  if(ready && op.status==='ACTIVE' && op.netrunner) {
    const {rows:active}=await c.query(activeSessions,[op.company,now]);
    if(op.action==='scan-network') {
      for(const s of active) await c.query(`INSERT INTO wave1_detected_sessions(id,company,attacker,session_key,expires_ms)
        VALUES($1,$2,$3,$4,$5) ON CONFLICT(company,attacker,session_key) DO NOTHING`,
        [randomUUID(),op.company,s.attacker,s.session_key,s.state.accessUntil]);
      await c.query(`UPDATE wave1_backdoors SET detected=true WHERE gateway=(SELECT gateway_id FROM wave1_companies WHERE corporation_id=$1)
        AND installed_ms<=$2 AND NOT deleted AND NOT detected`,[op.company,now]);
      outcome='scanned';
    } else if(op.action==='remove-backdoor') {
      const {rows:[link]}=await c.query(`UPDATE wave1_backdoors SET deleted=true WHERE id=$1 AND detected AND NOT deleted
        AND gateway=(SELECT gateway_id FROM wave1_companies WHERE corporation_id=$2) RETURNING company,gateway`,[op.backdoor,op.company]);
      if(link) {
        const {rows:[raid]}=await c.query('SELECT state FROM wave1_training WHERE corporation_id=$1 FOR UPDATE',[link.company]);
        if(raid?.state.accessUntil && raid.state.gateway===link.gateway) await revokeRaid(c,link.company,raid.state);
        outcome='removed';
      }
    } else {
      const {rows:[d]}=await c.query('SELECT attacker,session_key FROM wave1_detected_sessions WHERE id=$1 AND company=$2',[op.detection,op.company]);
      const target=active.find(s=>s.attacker===d?.attacker && s.session_key===d.session_key);
      if(target) {
        await revokeRaid(c,target.attacker,target.state);
        outcome='revoked';
      }
    }
  }
  await c.query('UPDATE wave1_defense_ops SET outcome=$2 WHERE id=$1',[id,outcome]);
}
