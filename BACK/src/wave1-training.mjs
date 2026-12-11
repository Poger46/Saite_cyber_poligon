import {randomUUID} from 'node:crypto';
import {memoryApprovals,memoryDataCost} from './memory-approvals.mjs';
import {waveMember} from './wave1-authority.mjs';
import {uuid} from './uuid.mjs';
import {nextUnknownGateway,recordGatewayDiscovery,readSegment} from './topology.mjs';
import {createGameMode,applyMinigameAction,gameOutcome} from './minigames.mjs';
import {hackPayout,splitHackCredits} from '../../FRONT/hack-payout.mjs';
import {antiFarmMultiplier} from './platform.mjs';
import {withdraw,targetInventory} from './storage-lots.mjs';
import profile from '../config/mvp-economy-r5.json' with {type:'json'};

const hour=3600000, quarter=hour/4;
const fresh=()=>({phase:'unknown',version:0,due:null,accessUntil:null,reserved:0,member:null,owner:null,game:null,message:''});
export async function trainingState(c,id) {
  return (await c.query('SELECT state FROM wave1_training WHERE corporation_id=$1',[id])).rows[0]?.state ?? fresh();
}
async function save(c,id,s) {
  s.version++;
  await c.query('INSERT INTO wave1_training VALUES($1,$2) ON CONFLICT(corporation_id) DO UPDATE SET state=excluded.state',[id,s]);
}
async function character(c,player,now) {
  const tick=Math.floor(now/quarter);
  await c.query('INSERT INTO wave1_characters(player_id,action_tick) VALUES($1,$2) ON CONFLICT DO NOTHING',[player,tick]);
  const ch=(await c.query('SELECT * FROM wave1_characters WHERE player_id=$1 FOR UPDATE',[player])).rows[0];
  const cap=ch.memory?22:20;
  if (tick>Number(ch.action_tick)) {
    ch.actions=Math.min(cap,ch.actions+tick-Number(ch.action_tick));
    await c.query('UPDATE wave1_characters SET actions=$2,action_tick=$3 WHERE player_id=$1',[player,ch.actions,tick]);
  }
  return {actions:ch.actions,cap,memory:ch.memory};
}
export async function spendAction(c,player,now,fail,count=1) {
  const ch=await character(c,player,now);
  if(ch.actions<count) fail(409,'NO_ACTIONS','Не хватает действий');
  await c.query('UPDATE wave1_characters SET actions=actions-$2 WHERE player_id=$1',[player,count]);
}
async function targetStock(c,now) {
  const period=Math.floor(now/hour);
  return (await c.query('UPDATE wave1_training_target SET stock=least(30,stock+5*greatest(0,$1::bigint-replenished_hour)),replenished_hour=greatest(replenished_hour,$1) WHERE singleton RETURNING stock',[period])).rows[0].stock;
}
async function policy(c,id,member) {
  const rows=(await c.query("SELECT id,player_id,role,netrunner,hack_credit_pct FROM corporation_memberships WHERE corporation_id=$1 AND status='ACTIVE'",[id])).rows;
  const actor=rows.find(r=>r.id===member);
  if (!actor?.netrunner) return null;
  const managed=rows.some(r=>['OWNER','DEPUTY'].includes(r.role));
  return {actor,credits:rows.length===1?100:managed?actor.hack_credit_pct:null};
}
async function event(c,id,player,kind,now,total,personal,remaining=0) {
  await c.query('INSERT INTO wave1_training_events(corporation_id,player_id,kind,game_ms,amount,personal,remaining) VALUES($1,$2,$3,$4,$5,$6,$7)',[id,player,kind,now,total,personal,remaining]);
}
function reset(s,phase,message) {
  delete s.viaBackdoor;
  delete s.installSupport;
  delete s.installFrom;
  delete s.rewardLevel;
  delete s.pendingGateway;
  delete s.storage;
  delete s.sessionId;
  Object.assign(s,{phase,due:null,accessUntil:null,reserved:0,member:null,owner:null,game:null,message});
}
function canDisconnect(s,member) {
  return !!member?.netrunner && member.id===(s.owner??s.member) &&
    (s.accessUntil!=null || s.phase==='playing' || (s.phase==='scanning' && !s.pendingGateway));
}
export function nextTrainingTime(s) {
  return Math.min(s.due??Infinity,s.accessUntil??Infinity);
}
function canCancel(s,member) {
  return !!member?.netrunner && member.id===s.member && s.due!=null &&
    ['scanning','playing','decrypting','transferring','installing'].includes(s.phase);
}
export async function revokeRaid(c,id,state) {
  const released=state.reserved;
  if(state.phase==='transferring') state.transferOutcome='revoked';
  reset(state,'known','Защитник отозвал сеанс. Резерв освобождён.');
  state.requested=null;
  await save(c,id,state);
  return released;
}
export async function projectedDelivery(c,row,s) {
  if(s.phase!=='transferring'||!s.reserved) return null;
  const at=Math.min(s.due,s.accessUntil??Infinity);
  if(at===s.accessUntil || !(await policy(c,row.corporation_id,s.member)) ||
     (s.owner && s.owner!==s.member && !(await policy(c,row.corporation_id,s.owner)))) return {at,units:0};
  let stock;
  if(s.target) {
    const victim=await targetInventory(c,row.corporation_id,s.target,at,profile.pvp);
    stock=victimStock(s,victim);
  } else {
    const {rows:[target]}=await c.query('SELECT least(30,stock+5*greatest(0,$1::bigint-replenished_hour))::int AS units FROM wave1_training_target WHERE singleton',[Math.floor(at/hour)]);
    stock=target.units;
  }
  return {at,units:Math.min(stock,s.reserved)};
}
export async function cancelProtectedTransfers(c,id,own) {
  // The world settlement lock serializes incoming and outgoing reservations.
  const inbound=(await c.query(`SELECT corporation_id,state FROM wave1_training
    WHERE state->>'phase'='transferring' AND state->>'target'=$1::text FOR UPDATE`,[id])).rows;
  for(const entry of inbound) {
    reset(entry.state,'known','Перенос отменён защитой компании. Резерв освобождён.');
    await save(c,entry.corporation_id,entry.state);
  }
  if(own.phase==='transferring' && own.target) {
    reset(own,'known','Перенос отменён защитой компании. Резерв освобождён.');
    await save(c,id,own);
  }
}
function victimStock(s,victim) {
  return victim && !victim.protected && (!s.storage || s.storage===victim.storage) ? victim.stock : 0;
}
// The caller holds the company lock and merges this event with the hourly bills and production.
export function scanPower(meters) {
  let free=profile.limits.gateway_power-profile.limits.gateway_base_load;
  for(const node of meters) {
    if(node.since===null) continue;
    if(node.kind==='gpu') free+=profile.servers.gpu.K*node.level;
    if(node.kind==='support') free-=profile.limits.support_base_power;
    if(node.kind==='storage') free-=profile.limits.storage_base_power;
  }
  return free;
}
export function raidLoad(phase) {
  return ({scanning:10,playing:20,decrypting:20,transferring:10,installing:7})[phase]??0;
}

export async function backdoorFleet(c,row,meters,s) {
  const {rows:links}=await c.query(`SELECT b.id,b.gateway,b.support,n.corporation_id AS target,
    n.status='AVAILABLE' AND w.online AND host.status='AVAILABLE' AS reachable
    FROM wave1_backdoors b JOIN nodes n ON n.id=b.gateway JOIN nodes host ON host.id=b.support
    JOIN wave1_companies w ON w.gateway_id=n.id WHERE b.company=$1 AND NOT b.deleted ORDER BY b.installed_ms,b.id`,[row.corporation_id]);
  const supports=meters.filter(m=>m.kind==='support').map(m=>({id:m.id,on:m.since!==null,
    slots:profile.servers.support.K*m.level,used:Number(s.installSupport===m.id)}));
  let free=scanPower(meters);
  for(const link of links) {
    const host=supports.find(n=>n.id===link.support);
    if(host) host.used++;
    link.active=Boolean(row.online && link.reachable && host?.on && host.used<=host.slots && free>=profile.limits.backdoor_power);
    if(link.active) free-=profile.limits.backdoor_power;
  }
  return {links,supports,free};
}

export async function checkBackdoorSession(c,row,meters,s) {
  if(!s.viaBackdoor && !s.installSupport) return;
  const fleet=await backdoorFleet(c,row,meters,s);
  if(s.viaBackdoor && !fleet.links.some(l=>l.id===s.viaBackdoor && l.active) ||
     s.installSupport && !fleet.supports.some(n=>n.id===s.installSupport && n.on)) {
    reset(s,'known','Поддержка недоступна. Операция остановлена, резерв освобождён.');
    await save(c,row.corporation_id,s);
  }
}

export async function finishTraining(c,row,s,time,meters) {
  const id=row.corporation_id;
  const pay=await policy(c,id,s.member);
  const lostOwner=s.owner && s.owner!==s.member && !(await policy(c,id,s.owner));
  if (!row.online || !pay || lostOwner || (s.accessUntil!==null && time>=s.accessUntil)) {
    reset(s,s.phase==='scanning'?'unknown':'known','Доступ закончился. Резерв освобождён.');
  } else if(s.phase==='installing') {
    const fleet=await backdoorFleet(c,row,meters,s);
    const host=fleet.supports.find(n=>n.id===s.installSupport);
    const allowed=host?.on && host.used<=host.slots && fleet.free>=7 && await readSegment(c,pay.actor.player_id,s.gateway,time);
    if(allowed) {
      await c.query('INSERT INTO wave1_backdoors(id,company,gateway,support,installed_ms) VALUES($1,$2,$3,$4,$5)',[randomUUID(),id,s.gateway,host.id,time]);
    }
    delete s.installSupport;
    delete s.installFrom;
    Object.assign(s,{phase:'access',due:null,message:allowed?'Игровой бэкдор установлен.':'Установка отменена.'});
  } else if (s.phase==='scanning' && s.pendingGateway) {
    const found=scanPower(meters)>=10 && await recordGatewayDiscovery(c,id,s.pendingGateway);
    if(found) c.emit?.('wave-gateway-discovered',id);
    reset(s,'unknown',found?'Новый шлюз появился на карте.':'Разведка завершена без открытия шлюза.');
  } else if (s.phase==='scanning') {
    reset(s,'known',s.target?'Шлюз компании обнаружен.':'Учебный шлюз L2 обнаружен.');
  } else if (s.phase==='playing') {
    reset(s,'known','Время мини-игры истекло.');
  } else if (s.phase==='decrypting') {
    Object.assign(s,{phase:'decoded',due:null,message:'Хранилище расшифровано.'});
  } else if (s.phase==='transferring') {
    const victim=s.target?await targetInventory(c,id,s.target,time,profile.pvp):null;
    const available=s.target?victimStock(s,victim):await targetStock(c,time);
    const n=Math.min(s.reserved,available);
    let debits=null;
    if(s.target) {
      const taken=await withdraw(c,s.target,n);
      debits=taken.debits;
      await c.query('UPDATE wave1_companies SET stored_data=stored_data-$2 WHERE corporation_id=$1',[s.target,taken.corporate]);
    } else await c.query('UPDATE wave1_training_target SET stock=stock-$1 WHERE singleton',[n]);
    await c.query(`INSERT INTO wave1_training_events(corporation_id,player_id,kind,game_ms,amount,personal,remaining,corporate_remaining,source_id,debits)
      VALUES($1,$2,'TRANSFER',$3,$4,0,0,$4,$5,$6::jsonb)`,[id,pay.actor.player_id,time,n,s.target??null,JSON.stringify(debits)]);
    row.stored_data+=n;
    const requested=s.requested??s.reserved;
    const message=n
      ? `Доставлено ${n} из ${requested}. В хранилище компании поступило ${n} ед.`
      : `Запрошено ${requested}. К моменту доставки запас цели исчерпан. Добычи нет, резерв освобождён.`;
    Object.assign(s,{phase:'decoded',transferOutcome:'delivered',deliveredUnits:n,due:null,reserved:0,requested:null,message});
  }
  await save(c,id,s);
}
async function dailyTaken(c,id,now) {
  return (await c.query("SELECT coalesce(sum(amount),0)::int n FROM wave1_training_events WHERE kind='TRANSFER' AND source_id IS NULL AND corporation_id=$1 AND game_ms>$2",[id,now-24*hour])).rows[0].n;
}
function transferReceipt(record) {
  return record.transfer_result ?? {ok:true,version:record.version,status:'unknown',requested:record.command.amount,delivered:null,reserved:0};
}

export async function transferHistory(c,company,player,before) {
  const pageSize=20;
  const {rows}=await c.query(`SELECT r.version,r.command,r.transfer_result FROM wave1_training_receipts r
    WHERE r.corporation_id=$1 AND r.player_id=$2 AND r.command->>'action'='transfer'
      AND r.version<$3 AND EXISTS (SELECT 1 FROM corporation_memberships m
        WHERE m.corporation_id=r.corporation_id AND m.player_id=r.player_id AND m.status='ACTIVE')
    ORDER BY r.version DESC LIMIT $4`,[company,player,before,pageSize+1]);
  const receipts=rows.slice(0,pageSize).map(transferReceipt);
  return {receipts,nextBefore:rows.length>pageSize?receipts.at(-1).version:null};
}

export async function trainingView(c,row,player,now,s) {
  const id=row.corporation_id;
  const ch=await character(c,player,now);
  const member=await waveMember(c,id,player);
  const game=s.game;
  const availableStock=(await c.query('SELECT least(30,stock+5*greatest(0,$1::bigint-replenished_hour))::int AS n FROM wave1_training_target WHERE singleton',[Math.floor(now/hour)])).rows[0].n;
  const victim=s.target?await targetInventory(c,id,s.target,now,profile.pvp):null;
  const ownRequest=(await c.query('SELECT id,status FROM wave1_memory_requests WHERE membership_id=$1 ORDER BY created_at DESC LIMIT 1',[member?.id])).rows[0]??null;
  const canApprove=member?.canSpend===true;
  const pending=canApprove?(await c.query(`SELECT r.id,p.display_name FROM wave1_memory_requests r
    JOIN corporation_memberships m ON m.id=r.membership_id JOIN players p ON p.id=m.player_id
    WHERE m.corporation_id=$1 AND m.status='ACTIVE' AND r.status='pending' ORDER BY r.created_at,r.id`,[id])).rows:[];
  const memoryBudget=canApprove?{
    available:row.online && !row.storage_frozen && row.storage_status==='AVAILABLE'?row.stored_data:0,
    requested:pending.length*memoryDataCost,unitCost:memoryDataCost
  }:null;
  const recentApprovals=member?await memoryApprovals(c,id,'company'):[];
  const {rows:[latest]}=await c.query(`SELECT version,command,transfer_result FROM wave1_training_receipts
    WHERE corporation_id=$1 AND player_id=$2 AND command->>'action'='transfer' ORDER BY version DESC LIMIT 1`,[id,player]);
  return {...ch,latestTransfer:latest?{command:latest.command,receipt:transferReceipt(latest)}:null,actingDirector:!!member?.actingDirector,canSpend:canApprove,needsAppointment:!!member?.needsAppointment,memoryRequest:ownRequest,pendingMemory:pending,memoryBudget,recentApprovals,netrunner:!!member?.netrunner,canAct:!s.member||member?.id===s.member||['access','decoded'].includes(s.phase),
    canDisconnect:canDisconnect(s,member),canCancel:canCancel(s,member),
    segment:member?.netrunner && row.online && s.accessUntil>now && (s.gateway || s.target)
      ? {gateway:s.gateway??null,corporation:s.target??null,expiresAt:s.accessUntil} : null,
    target:s.target??null,rewardLevel:s.rewardLevel??(s.phase==='playing' || (!s.gateway && !s.target)?2:null),protected:victim?.protected??false,capQuota:victim?.cap??30,
    availableStock:s.target?(['decoded','transferring'].includes(s.phase)?victim?.stock??0:0):availableStock,phase:s.phase,version:s.version,message:s.message,seconds:s.due===null?null:Math.max(0,Math.ceil((s.due-now)/1000)),
    position:game?.position,choices:game?.graph[game.position],blocked:game?.blocked,
    allowance:victim?victim.allowance:Math.max(0,30-await dailyTaken(c,id,now)-s.reserved)};
}
export async function trainingCommand(c,row,s,player,cmd,now,fail,occupied,capacity,meters) {
  const id=row.corporation_id;
  const member=await waveMember(c,id,player);
  if (!member) fail(403,'MEMBERSHIP_REQUIRED','Требуется активное членство');
  const ch=await character(c,player,now);
  if(cmd.action==='memory') fail(409,'REQUEST_REQUIRED','Для улучшения подайте заявку на данные компании');
  if(cmd.action==='request-memory') {
    const key=uuid(cmd.requestId,'requestId');
    const prior=(await c.query('SELECT membership_id FROM wave1_memory_requests WHERE id=$1',[key])).rows[0];
    if(prior && prior.membership_id!==member.id) fail(409,'REQUEST_CONFLICT','Этот запрос уже использован');
    if(prior || ch.memory) return;
    await c.query('INSERT INTO wave1_memory_requests(id,membership_id) VALUES($1,$2) ON CONFLICT DO NOTHING',[key,member.id]);
    return;
  }
  if(['approve-memory','reject-memory','cancel-memory'].includes(cmd.action)) {
    const cancel=cmd.action==='cancel-memory';
    if(!cancel && !member.canSpend) fail(403,'FORBIDDEN','Требуются полномочия директора, заместителя или бухгалтера');
    const request=(await c.query(`SELECT r.*,m.player_id FROM wave1_memory_requests r JOIN corporation_memberships m ON m.id=r.membership_id
      WHERE r.id=$1 AND m.corporation_id=$2 AND m.status='ACTIVE' FOR UPDATE OF r,m`,[uuid(cmd.requestId,'requestId'),id])).rows[0];
    if(!request || (cancel && request.membership_id!==member.id)) fail(404,'REQUEST_NOT_FOUND','Заявка не найдена');
    const status=cancel?'cancelled':cmd.action==='approve-memory'?'approved':'rejected';
    if(request.status===status) return;
    if(request.status!=='pending') fail(409,'REQUEST_CLOSED','Заявка уже закрыта');
    if(status==='approved') {
      const applicant=await character(c,request.player_id,now);
      if(applicant.memory) fail(409,'ALREADY_INSTALLED','Улучшение уже установлено');
      const available=await c.query("SELECT id FROM nodes WHERE id=$1 AND status='AVAILABLE' FOR UPDATE",[row.storage_id]);
      if(!row.online || row.storage_frozen || !available.rowCount || row.stored_data<memoryDataCost)
        fail(409,'COMPANY_DATA_REQUIRED','Нужно 10 данных в доступном хранилище компании');
      if(!applicant.actions) fail(409,'NO_ACTIONS','У заявителя нет свободного действия');
      const debit=await c.query('UPDATE players SET personal_credits=personal_credits-300 WHERE id=$1 AND personal_credits>=300',[request.player_id]);
      if(!debit.rowCount) fail(409,'MEMORY_CREDITS','На личном счёте заявителя нужно 300 кредитов');
      await withdraw(c,id,memoryDataCost);
      await c.query('UPDATE wave1_companies SET stored_data=stored_data-$2 WHERE corporation_id=$1',[id,memoryDataCost]);
      await c.query('UPDATE wave1_characters SET actions=actions-1,memory=true WHERE player_id=$1',[request.player_id]);
      await event(c,id,request.player_id,'MEMORY',now,300,300);
    }
    await c.query('UPDATE wave1_memory_requests SET status=$2,decided_at=now(),decided_by=$3 WHERE id=$1',[request.id,status,player]);
    return;
  }
  if(cmd.action==='transfer' && Number.isInteger(cmd.version) && cmd.version>=0 && cmd.version<=2147483647 && cmd.version!==s.version) {
    const {rows:[prior]}=await c.query(`SELECT version,command,transfer_result FROM wave1_training_receipts
      WHERE corporation_id=$1 AND version=$2 AND player_id=$3 AND command=$4::jsonb`,[id,cmd.version,player,cmd]);
    if(prior) return transferReceipt(prior);
  }
  if(!member.netrunner) fail(403,'NETRUNNER_REQUIRED','Нужен допуск нетраннера');
  if(cmd.action==='release-backdoor') {
    const link=uuid(cmd.link,'link');
    const prior=(await c.query('SELECT actor,payload,result FROM wave1_recovery_receipts WHERE corporation_id=$1 AND request_id=$2',[id,link])).rows[0];
    if(prior) {
      if(prior.actor!==player || prior.payload.action!==cmd.action) fail(409,'BACKDOOR_UNAVAILABLE','Игровой бэкдор уже снят');
      return prior.result;
    }
    const removed=await c.query('UPDATE wave1_backdoors SET deleted=true WHERE id=$1 AND company=$2 AND NOT deleted RETURNING id',[link,id]);
    if(!removed.rowCount) fail(409,'BACKDOOR_UNAVAILABLE','Игровой бэкдор недоступен');
    await spendAction(c,player,now,fail);
    if(s.viaBackdoor===link) {
      reset(s,'known','Игровой бэкдор снят владельцем. Сеанс закрыт, резерв освобождён.');
      await save(c,id,s);
    }
    const result={link,status:'removed'};
    await c.query('INSERT INTO wave1_recovery_receipts VALUES($1,$2,$3,$4,$5)',[id,link,player,{action:cmd.action,link},result]);
    return result;
  }
  if(!row.online) fail(409,'OFFLINE','Оборудование отключено');
  if (!Number.isSafeInteger(cmd.version) || cmd.version<0 || cmd.version>2147483647) fail(400,'INVALID_VERSION','Неверная версия рейда');
  if(cmd.version!==s.version) {
    const replay=await c.query('SELECT 1 FROM wave1_training_receipts WHERE corporation_id=$1 AND version=$2 AND player_id=$3 AND command=$4::jsonb',[id,cmd.version,player,cmd]);
    if(replay.rowCount) return;
    fail(409,'STALE_TRAINING','Состояние рейда изменилось. Обновите экран.');
  }
  if(cmd.action!=='disconnect' && s.member && s.member!==member.id && !['access','decoded'].includes(s.phase)) fail(409,'TRAINING_BUSY','Рейд выполняет другой участник');
  if(['decode','transfer'].includes(cmd.action) && (cmd.gateway || cmd.storage || s.storage)) {
    const gateway=uuid(cmd.gateway??s.gateway,'gateway');
    const storage=uuid(cmd.storage??s.storage,'storage');
    const segment=await readSegment(c,player,gateway,now);
    if(!s.target || segment?.expiresAt==null || segment.storage!==storage || (s.storage && s.storage!==storage))
      fail(409,'RAID_STORAGE_CHANGED','Хранилище недоступно в текущем сеансе');
    s.storage=storage;
  }
  let cost=0, external=0;
  if(cmd.action==='cancel-action') {
    if(!canCancel(s,member)) fail(409,'CANCEL_UNAVAILABLE','Действие уже завершилось или принадлежит другому участнику.');
    const message='Действие отменено.';
    if(s.phase==='scanning' || s.phase==='playing') {
      const scanning=s.phase==='scanning';
      reset(s,scanning?'unknown':'known',message);
      if(scanning) {s.gateway=null;s.target=null;}
    } else {
      if(s.phase==='transferring') {
        s.transferOutcome='cancelled';s.deliveredUnits=0;s.reserved=0;s.requested=null;
      }
      s.phase=s.phase==='transferring'?'decoded':s.phase==='installing'?(s.installFrom??'access'):'access';
      delete s.installSupport;delete s.installFrom;
      s.due=null;s.message=message;
    }
  } else if(cmd.action==='disconnect') {
    if(!canDisconnect(s,member)) fail(403,'DISCONNECT_UNAVAILABLE','Отключиться может участник, который начал подключение.');
    if(s.phase==='transferring') {
      s.transferOutcome='cancelled';
      s.deliveredUnits=0;
    }
    reset(s,'unknown','Вы отключились от сервера.');
    s.target=null;s.gateway=null;s.requested=null;
  } else if(cmd.action==='install-backdoor' || cmd.action==='enter-backdoor') {
    const gateway=uuid(cmd.gateway,'gateway');
    const fleet=await backdoorFleet(c,row,meters,s);
    const link=fleet.links.find(l=>l.gateway===gateway);
    if(cmd.action==='install-backdoor') {
      const host=fleet.supports.find(n=>n.id===cmd.support);
      if(link || s.viaBackdoor || !s.target || s.gateway!==gateway || !['access','decoded'].includes(s.phase) ||
         !await readSegment(c,player,gateway,now)) fail(409,'INSTALL_SESSION','Нужна победа в мини-игре на этом шлюзе');
      if(!host?.on || host.used>=host.slots || fleet.free<9) fail(409,'SUPPORT_UNAVAILABLE','Нужны свободный слот работающей поддержки и мощность');
      Object.assign(s,{installFrom:s.phase,phase:'installing',installSupport:host.id,member:member.id,due:now+60000,message:'Идёт установка игрового бэкдора.'});
      cost=1;
    } else {
      if(!link?.active || fleet.free<2) fail(409,'BACKDOOR_UNAVAILABLE','Игровой бэкдор недоступен');
      if(!['known','unknown'].includes(s.phase)) fail(409,'RAID_BUSY','Есть открытая операция или сеанс');
      reset(s,'access','Сеанс открыт через игровой бэкдор.');
      Object.assign(s,{target:link.target,gateway,viaBackdoor:link.id,member:member.id,owner:member.id,sessionId:randomUUID(),accessUntil:now+30*60000});
    }
  } else if(['discover','scan'].includes(cmd.action) && ['unknown','known','decoded','access'].includes(s.phase)) {
    let target=null;
    let pendingGateway;
    if(cmd.action==='discover') {
      if(scanPower(meters)<10) fail(409,'SCAN_POWER','Для разведки нужно 10 свободной мощности');
      pendingGateway=await nextUnknownGateway(c,id);
      if(!pendingGateway) fail(409,'NO_UNKNOWN_GATEWAYS','Неизвестных шлюзов нет');
    } else if(cmd.gateway) {
      if (!/^[\da-f]{8}(-[\da-f]{4}){3}-[\da-f]{12}$/i.test(cmd.gateway)) fail(400,'INVALID_GATEWAY','Неверный шлюз');
      const known=(await c.query(`SELECT w.corporation_id FROM node_discoveries d
        JOIN nodes n ON n.id=d.node_id LEFT JOIN wave1_companies w ON w.gateway_id=n.id
        WHERE d.corporation_id=$2 AND n.id=$1 AND n.is_gateway AND n.visibility='PUBLIC'
          AND n.status='AVAILABLE' AND n.corporation_id IS DISTINCT FROM $2`,[cmd.gateway,id])).rows[0];
      if(!known) fail(404,'INVALID_GATEWAY','Шлюз ещё не обнаружен');
      target=known.corporation_id;
    }
    if(s.owner && s.owner!==member.id) fail(409,'TRAINING_BUSY','Сеанс открыт другим игроком');
    reset(s,'unknown','');
    s.target=target;
    s.gateway=cmd.action==='scan' && cmd.gateway ? cmd.gateway.toLowerCase() : null;
    if(pendingGateway) s.pendingGateway=pendingGateway;
    cost=1; external=2;
    Object.assign(s,{phase:'scanning',member:member.id,due:now+60000,message:'Идёт разведка.'});
  } else if(cmd.action==='play' && s.phase==='known') {
    cost=2; external=3;
    if(s.gateway || s.target) {
      const {rows:[gateway]}=await c.query(`SELECT n.id,n.difficulty FROM nodes n
        WHERE n.id=coalesce($1::uuid,(SELECT gateway_id FROM wave1_companies WHERE corporation_id=$2))
          AND n.is_gateway AND n.status='AVAILABLE' FOR SHARE`,[s.gateway??null,s.target??null]);
      if(!gateway) fail(409,'RAID_GATEWAY_UNAVAILABLE','Шлюз цели недоступен');
      s.gateway=gateway.id;
      s.rewardLevel=gateway.difficulty;
    } else s.rewardLevel=2;
    const game=createGameMode('PACKET_ROUTE',2);
    Object.assign(s,{phase:'playing',member:member.id,game:game.state,due:now+game.durationSeconds*1000,message:'Доведите пакет до EXIT по соседним узлам.'});
  } else if(cmd.action==='move' && s.phase==='playing') {
    const incident={minigame_type:'PACKET_ROUTE',difficulty_snapshot:2,owner_type:'SYSTEM'};
    const {result}=applyMinigameAction(incident,s.game,'ATTACKER',{command:'ROUTE',node:cmd.node});
    s.message=result.message;
    const outcome=gameOutcome('PACKET_ROUTE',s.game);
    if(outcome.defenseWon) reset(s,'known','Учебная защита остановила пакет.');
    if(outcome.attackWon) {
      const target=s.gateway??(s.target?(await c.query('SELECT gateway_id FROM wave1_companies WHERE corporation_id=$1',[s.target])).rows[0].gateway_id:'training');
      const level=s.rewardLevel??2; // An attack started on the previous release used L2.
      const recent=(await c.query(`SELECT count(*)::int n FROM wave1_training_events
        WHERE kind='WIN' AND corporation_id=$1 AND win_target=$2 AND game_ms>$3 AND game_ms<=$4`,[id,target,now-quarter,now])).rows[0].n;
      const base=hackPayout(level,antiFarmMultiplier(recent));
      const pay=await policy(c,id,s.member);
      const award=pay.credits===null?base:splitHackCredits(base,pay.credits);
      await c.query('UPDATE players SET personal_credits=personal_credits+$2 WHERE id=$1',[player,award.personalCredits]);
      if(award.credits>0) {
        const key=`wave1:win:${id}:${cmd.version}`;
        await c.query(`WITH credited AS (
          UPDATE corporations SET credits=credits+$2 WHERE id=$1 RETURNING id,credits
        ) INSERT INTO economy_transactions(id,corporation_id,actor_player_id,type,amount,balance_after,idempotency_key)
          SELECT $3,id,$4,'INCIDENT_REWARD',$2,credits,$5 FROM credited`,
          [id,award.credits,randomUUID(),player,key]);
      }
      await c.query(`INSERT INTO wave1_training_events(corporation_id,player_id,kind,game_ms,amount,personal,win_target,win_level)
        VALUES($1,$2,'WIN',$3,$4,$5,$6,$7)`,[id,player,now,award.credits+award.personalCredits,award.personalCredits,target,level]);
      Object.assign(s,{phase:'access',owner:member.id,sessionId:randomUUID(),game:null,due:null,accessUntil:now+30*60000,message:`Шлюз открыт. Лично: ${award.personalCredits} кредитов, компании: ${award.credits}.`});
    }
  } else if(cmd.action==='decode' && s.phase==='access') {
    cost=1;
    Object.assign(s,{phase:'decrypting',member:member.id,due:now+300000,message:'Идёт расшифровка.'});
  } else if(cmd.action==='transfer' && s.phase==='decoded') {
    const requested=cmd.amount;
    if (!Number.isInteger(requested)||requested<1||requested>10) fail(400,'INVALID_AMOUNT','Допустимо от 1 до 10 единиц');
    const victim=s.target?await targetInventory(c,id,s.target,now,profile.pvp):null;
    if(victim?.protected) fail(409,'PVP_PROTECTED','Перенос временно закрыт защитой одной из компаний');
    const quota=victim?victim.allowance:30-await dailyTaken(c,id,now);
    const n=Math.min(requested,quota,capacity-occupied,s.target?victim?.stock??0:await targetStock(c,now));
    if(n<=0) fail(409,'TRANSFER_UNAVAILABLE','Нет места, доступных данных или суточной квоты');
    cost=1;
    delete s.transferOutcome;
    delete s.deliveredUnits;
    Object.assign(s,{phase:'transferring',transferId:randomUUID(),member:member.id,requested,reserved:n,due:now+120000,message:`Зарезервировано ${n} мест. Запрошено ${requested}.`});
  } else {
    fail(409,'INVALID_PHASE','Действие недоступно на этом этапе рейда');
  }
  if(external && member.needsAppointment) fail(409,'LEADERSHIP_REQUIRED','Для расхода буфера организатор должен назначить директора или бухгалтера');
  if(cost && s.due!==null) {
    const {rows:[defense]}=await c.query(`SELECT count(*)::int AS pending,count(*) FILTER(WHERE member=$2)::int AS own
      FROM wave1_defense_ops WHERE company=$1 AND outcome='pending'`,[id,member.id]);
    if(defense.own>=2) fail(409,'DEFENSE_BUSY','Уже выполняются две операции');
    const fleet=await backdoorFleet(c,row,meters,s);
    if((defense.pending || fleet.links.length || s.installSupport) && fleet.free-5*defense.pending<raidLoad(s.phase)+(s.accessUntil?2:0))
      fail(409,'DEFENSE_POWER','Часть мощности занята защитой сети');
  }
  if(ch.actions<cost || row.external_data<external) fail(409,'TRAINING_RESOURCES','Недостаточно действий или внешних данных');
  const receipt=cmd.action==='transfer'
    ? {ok:true,version:cmd.version,status:'pending',requested:cmd.amount,delivered:0,reserved:s.reserved} : null;
  await c.query('INSERT INTO wave1_training_receipts(corporation_id,version,player_id,command,transfer_result) VALUES($1,$2,$3,$4,$5)',[id,cmd.version,player,cmd,receipt]);
  if(cost) await c.query('UPDATE wave1_characters SET actions=actions-$2 WHERE player_id=$1',[player,cost]);
  if(external) await c.query('UPDATE wave1_companies SET external_data=external_data-$2 WHERE corporation_id=$1',[id,external]);
  await save(c,id,s);
  return receipt;
}
