import {randomUUID, randomBytes} from 'node:crypto';
import {readFileSync} from 'node:fs';

export const waveEnabled = process.env.CYBER_WAVE1 === '1';
const profile = waveEnabled
  ? JSON.parse(readFileSync(new URL('../config/mvp-economy-r5.json', import.meta.url), 'utf8'))
  : null;
import {trainingState,personalStock,nextTrainingTime,finishTraining,trainingCommand,trainingView,spendAction} from './wave1-training.mjs';
import {depositCorporate,withdraw} from './storage-lots.mjs';
const hour = 3600000;
const clockSql = 'SELECT floor(extract(epoch FROM (clock_timestamp()-epoch))*1000)::bigint AS ms FROM wave1_clock';
async function gameTime(client) {
  return Number((await client.query(clockSql)).rows[0].ms);
}

export async function createCompany(c, id, name, fail) {
  const created = await c.query(`INSERT INTO corporations(id,name,credits) VALUES($1,$2,$3)
    ON CONFLICT (id) DO NOTHING RETURNING id`, [id,name,profile.start.credits]);
  if (!created.rowCount) {
    const prior = (await c.query('SELECT c.name FROM corporations c JOIN wave1_companies w ON w.corporation_id=c.id WHERE c.id=$1',[id])).rows[0];
    if (prior?.name !== name) fail(409,'CREATE_CONFLICT','Этот ключ создания уже использован');
    return {id,name};
  }
  const gateway=randomUUID(), gpu=randomUUID(), storage=randomUUID();
  await c.query(`INSERT INTO nodes(id,corporation_id,owner_type,name,server_type,difficulty,parent_node_id,is_gateway,visibility) VALUES
    ($1,$4,'PLAYER','Шлюз','INFRASTRUCTURE',1,NULL,true,'PUBLIC'),
    ($2,$4,'PLAYER','GPU L1','INFRASTRUCTURE',1,$1,false,'BEHIND_GATEWAY'),
    ($3,$4,'PLAYER','Хранилище L1','INFORMATION',1,$1,false,'BEHIND_GATEWAY')`,[gateway,gpu,storage,id]);
  const due = await gameTime(c) + hour;
  await c.query(`INSERT INTO wave1_companies(corporation_id,gateway_id,gpu_id,storage_id,external_data,stored_data,next_bill,next_storage,born_ms)
    VALUES($1,$2,$3,$4,10,$5,$6,$6,$7)`,[id,gateway,gpu,storage,profile.start.corporate_data,due,due-hour]);
  await depositCorporate(c,id,profile.start.corporate_data,due-hour,'OPENING');
  await ledger(c,id,'START_GRANT',profile.start.credits,profile.start.credits,id,'start');
  return {id,name};
}

async function ledger(c,id,type,amount,balance,node,period) {
  await c.query(`INSERT INTO economy_transactions(id,corporation_id,type,amount,balance_after,entity_id,idempotency_key)
    VALUES($1,$2,$3,$4,$5,$6,$7)`,[randomUUID(),id,type,amount,balance.toString(),node,`wave1:${node}:${type}:${period}`]);
}

export async function settle(c,id,options={}) {
  // The small single-world MVP settles both ends of a transfer under the same lock.
  await c.query('SELECT singleton FROM wave1_training_target WHERE singleton FOR UPDATE');
  const now=await gameTime(c);
  const pending=`FROM wave1_training WHERE state->>'phase'='transferring' AND (state->>'due')::bigint <= $1`;
  const deliveries=await c.query(`SELECT corporation_id,state->>'target' AS victim,(state->>'due')::bigint AS deadline
    ${pending} ORDER BY deadline,corporation_id`,[now]);
  for (const delivery of deliveries.rows) {
    if(delivery.victim) await settleCompany(c,delivery.victim,Number(delivery.deadline),{deferDelivery:true});
    await settleCompany(c,delivery.corporation_id,Number(delivery.deadline));
  }
  const raid=await trainingState(c,id);
  if(raid.target && options.actorId) await settleCompany(c,raid.target,now);
  return settleCompany(c,id,now,options);
}

async function settleCompany(c,id,now,{newMode,actorId,command,fail,deferDelivery=false}={}) {
  const row = (await c.query(`SELECT w.*,c.credits FROM wave1_companies w JOIN corporations c ON c.id=w.corporation_id
    WHERE w.corporation_id=$1 FOR UPDATE OF w,c`,[id])).rows[0];
  if (!row) return null;
  if (newMode) {
    const member = (await c.query("SELECT role FROM corporation_memberships WHERE corporation_id=$1 AND player_id=$2 AND status='ACTIVE' FOR UPDATE",[id,actorId])).rows[0];
    if (!member || !['OWNER','OFFICER'].includes(member.role)) fail(403,'ROLE_REQUIRED','Для переключения нужен руководитель');
  }
  let bill=Number(row.next_bill), storage=Number(row.next_storage), balance=BigInt(row.credits);
  const fees=[[row.gpu_id,profile.servers.gpu.M],[row.storage_id,profile.servers.storage.M]];
  const raid=await trainingState(c,id);
  let personal=await personalStock(c,id);
  const supports=(await c.query('SELECT node_id,next_bill FROM wave1_support WHERE corporation_id=$1 ORDER BY next_bill,node_id',[id])).rows;
  const before = {bill,storage,mode:row.mode,stored:row.stored_data,online:row.online,debt:row.debt};
  for (;;) {
    const raidTime=deferDelivery && raid.phase==='transferring'?Infinity:nextTrainingTime(raid);
    const supportTime=row.online&&supports.length?Math.min(...supports.map(x=>Number(x.next_bill))):Infinity;
    const next=Math.min(bill,row.online?storage:Infinity,raidTime,supportTime);
    if(next>now) break;
    if(next===raidTime) {
      personal+=await finishTraining(c,row,raid,raidTime);
    } else if (row.online && next===storage) {
      if(row.mode==='auto' && row.stored_data>=profile.data.auto_high) row.auto_sell=true;
      if(row.mode==='auto' && row.auto_sell && row.stored_data<=profile.data.auto_low) row.auto_sell=false;
      if (row.mode==='accumulate' || (row.mode==='auto' && !row.auto_sell)) {
        const n=Math.max(0,Math.min(profile.servers.storage.K-personal-raid.reserved-row.stored_data,profile.data.production_hour));
        row.stored_data+=n;
        await depositCorporate(c,id,n,storage,'PRODUCTION');
        if(row.mode==='auto' && row.stored_data>=profile.data.auto_high) row.auto_sell=true;
      }
      else if (row.stored_data>=profile.data.monetize_consumption_hour) {
        row.stored_data-=profile.data.monetize_consumption_hour;
        await withdraw(c,id,profile.data.monetize_consumption_hour);
        if(row.mode==='auto' && row.stored_data<=profile.data.auto_low) row.auto_sell=false;
        balance+=BigInt(profile.data.monetize_income_hour);
        await ledger(c,id,'STORAGE_INCOME',profile.data.monetize_income_hour,balance,row.storage_id,storage);
      }
      storage+=hour;
    } else if(next===supportTime) {
      const support=supports.find(x=>Number(x.next_bill)===next);
      const fee=profile.servers.support.M;
      if(balance>=BigInt(fee)) {
        balance-=BigInt(fee);
        await ledger(c,id,'NODE_UPKEEP',-fee,balance,support.node_id,next);
      } else {row.debt+=fee;row.online=false;}
      support.next_bill=next+hour;
      await c.query('UPDATE wave1_support SET next_bill=$2 WHERE node_id=$1',[support.node_id,support.next_bill]);
    } else {
      row.external_data=Math.min(profile.external.capacity,row.external_data+profile.external.production_hour);
      if (row.online) {
        for (const [node,fee] of fees) {
          if (balance>=BigInt(fee)) {
            balance-=BigInt(fee);
            await ledger(c,id,'NODE_UPKEEP',-fee,balance,node,bill);
          } else {
            row.debt+=fee;
            row.online=false;
          }
        }
      }
      bill+=hour;
      if (!row.online && row.external_data===profile.external.capacity && bill<=now) bill+=hour*(1+Math.floor((now-bill)/hour));
    }
  }
  if (newMode && row.mode!==newMode) {
    if(newMode==='auto') {await spendAction(c,actorId,now,fail);row.auto_sell=row.stored_data>=profile.data.auto_high;}
    row.mode=newMode; storage=now+hour;
  }
  if (balance!==BigInt(row.credits)) await c.query('UPDATE corporations SET credits=$2 WHERE id=$1',[id,balance.toString()]);
  if (bill!==before.bill || storage!==before.storage || row.mode!==before.mode || row.stored_data!==before.stored || row.online!==before.online || row.debt!==before.debt) {
    await c.query(`UPDATE wave1_companies SET stored_data=$2,external_data=$3,mode=$4,online=$5,debt=$6,next_bill=$7,next_storage=$8,auto_sell=$9
      WHERE corporation_id=$1`,[id,row.stored_data,row.external_data,row.mode,row.online,row.debt,bill,storage,row.auto_sell]);
  }
  if(command) {
    await trainingCommand(c,row,raid,actorId,command,now,fail,personal+row.stored_data);
    return {ok:true};
  }
  const training=actorId ? await trainingView(c,id,actorId,now,raid) : null;
  return {training,occupied:personal+row.stored_data,reserved:raid.reserved,corporationId:id,credits:balance.toString(),storedData:row.stored_data,externalData:row.external_data,mode:row.mode,autoSell:row.auto_sell,supportCount:supports.length,online:row.online,debt:row.debt};
}

export async function buySupport(c,id,actor,requestId,fail) {
  const stock=await settle(c,id);
  const rights=(await c.query("SELECT role FROM corporation_memberships WHERE corporation_id=$1 AND player_id=$2 AND status='ACTIVE'",[id,actor])).rows[0];
  if(!['OWNER','OFFICER'].includes(rights?.role)) fail(403,'ROLE_REQUIRED','Для покупки нужен руководитель');
  const prior=(await c.query('SELECT node_id FROM wave1_support WHERE corporation_id=$1 AND request_id=$2',[id,requestId])).rows[0];
  if(prior) return {...prior,created:false};
  const count=stock.supportCount, factor=1+profile.formula.a*count;
  const data=Math.ceil(profile.servers.support.purchase_data_base*factor), price=Math.ceil(profile.servers.support.P*factor);
  if(!stock.online || stock.storedData<data) fail(409,'CORPORATE_DATA_REQUIRED','Недостаточно доступных корпоративных данных');
  if(BigInt(stock.credits)<BigInt(price)) fail(409,'NOT_ENOUGH_CREDITS','Недостаточно кредитов в казне');
  const limit=(await c.query('SELECT server_slot_limit,(SELECT count(*) FROM nodes WHERE corporation_id=$1) AS nodes FROM corporations WHERE id=$1',[id])).rows[0];
  if(Number(limit.nodes)>=limit.server_slot_limit) fail(409,'SERVER_LIMIT','Нет места для нового сервера');
  const now=await gameTime(c),node=randomUUID();
  await spendAction(c,actor,now,fail);
  await withdraw(c,id,data);
  await c.query('UPDATE wave1_companies SET stored_data=stored_data-$2 WHERE corporation_id=$1',[id,data]);
  const balance=BigInt(stock.credits)-BigInt(price);
  await c.query('UPDATE corporations SET credits=$2 WHERE id=$1',[id,balance.toString()]);
  await c.query(`INSERT INTO nodes(id,corporation_id,owner_type,name,server_type,difficulty,parent_node_id,visibility)
    SELECT $2,$1,'PLAYER','Поддержка L1','INFRASTRUCTURE',1,gateway_id,'BEHIND_GATEWAY' FROM wave1_companies WHERE corporation_id=$1`,[id,node]);
  await c.query('INSERT INTO wave1_support VALUES($1,$2,$3,$4)',[node,id,requestId,now+hour]);
  await ledger(c,id,'SERVER_PURCHASE',-price,balance,node,requestId);
  return {node_id:node,created:true};
}

export async function issueInvitation(c,id,login,role,hash,fail,netrunner=false) {
  if (!['OWNER','MEMBER'].includes(role)) fail(400,'INVALID_ROLE','Недопустимая роль');
  if (!(await c.query('SELECT corporation_id FROM wave1_companies WHERE corporation_id=$1 FOR UPDATE',[id])).rowCount) fail(404,'NOT_FOUND','Компания не найдена');
  if(role==='OWNER' && (await c.query("SELECT id FROM corporation_memberships WHERE corporation_id=$1 AND status='ACTIVE' AND role='OWNER'",[id])).rowCount) fail(409,'OWNER_EXISTS','Руководитель уже назначен');
  await c.query('DELETE FROM wave1_invitations WHERE corporation_id=$1 AND used_by IS NULL AND expires_at<=now()',[id]);
  const token=randomBytes(32).toString('base64url');
  await c.query('INSERT INTO wave1_invitations(token_hash,corporation_id,username,role,netrunner) VALUES($1,$2,$3,$4,$5)',[hash(token),id,login,role,netrunner===true]);
  return {token};
}

export async function admit(c,token,login,playerId,hash,fail) {
  const invite=(await c.query('UPDATE wave1_invitations SET used_by=$3 WHERE token_hash=$1 AND username=$2 AND used_by IS NULL AND expires_at>now() RETURNING corporation_id,role,netrunner',[hash(String(token||'')),login,playerId])).rows[0];
  if(!invite) fail(403,'INVITATION_REQUIRED','Требуется действительное именное приглашение');
  await settle(c,invite.corporation_id);
  const corp=(await c.query('SELECT member_limit FROM corporations WHERE id=$1 FOR UPDATE',[invite.corporation_id])).rows[0];
  const count=(await c.query("SELECT count(*)::int AS n FROM corporation_memberships WHERE corporation_id=$1 AND status='ACTIVE'",[invite.corporation_id])).rows[0].n;
  if(count>=corp.member_limit) fail(409,'MEMBER_LIMIT','Достигнут лимит участников');
  await c.query('INSERT INTO corporation_memberships(id,corporation_id,player_id,role,netrunner) VALUES($1,$2,$3,$4,$5)',[randomUUID(),invite.corporation_id,playerId,invite.role,invite.netrunner]);
}
