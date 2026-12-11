import {waveMember} from './wave1-authority.mjs';
import {randomUUID, randomBytes, createHash} from 'node:crypto';
import {activePayroll} from './payroll.mjs';
import {fundEquipment} from './storage-funding.mjs';
import {replacementSale,buyReplacement} from './replacement-storage.mjs';
import {readFileSync} from 'node:fs';

export const waveEnabled = process.env.CYBER_WAVE1 === '1';
const profile = waveEnabled
  ? JSON.parse(readFileSync(new URL('../config/mvp-economy-r5.json', import.meta.url), 'utf8'))
  : null;
import {trainingState,nextTrainingTime,finishTraining,cancelProtectedTransfers,trainingCommand,trainingView,spendAction,projectedDelivery,scanPower,backdoorFleet,checkBackdoorSession} from './wave1-training.mjs';
import {depositCorporate,withdraw} from './storage-lots.mjs';
import {finishDefense,startDefense} from './raid-defense.mjs';
import {hour,loadMeters,saveMeters,nextInvoice,invoice,stopMeters,startMeter,storageCycle,preview,upkeepForNextDay,storageForecast,supportPrice,equipmentUpgradePreview,storageTerms} from './recovery.mjs';
import {advanceCase,beginCase,clearCase,lotTerms,publishLot,publicLots} from './auction-publication.mjs';
import {awardLot,auctionEntry,bid} from './auction-bids.mjs';
import {saleTime,saleCommand,saleView,acceptSale,addNodeArrears,repayNodeArrears} from './node-sale.mjs';
const clockSql = 'SELECT floor(extract(epoch FROM (clock_timestamp()-epoch))*1000)::bigint AS ms FROM wave1_clock';
export async function gameTime(client) {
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
  if(['pay','publish'].includes(options.recovery?.action))
    await c.query("SELECT set_config('application_name',$1,true)",['wave1:'+options.recovery.action]);
  // The small single-world MVP settles both ends of a transfer under the same lock.
  await c.query('SELECT singleton FROM wave1_training_target WHERE singleton FOR UPDATE');
  const now=await gameTime(c);
  const saleNow=await saleTime(c,now);
  await c.query("UPDATE wave1_sale_proposals SET status='EXPIRED' WHERE status='OPEN' AND expires_ms<=$1",[saleNow]);
  // Replay cross-company transfers in game-time order, even after a scheduler outage.
  const deliveries=(await c.query(`SELECT corporation_id,state->>'target' AS victim,(state->>'due')::bigint AS deadline,NULL::uuid AS lot,NULL::uuid AS buyer,NULL::uuid AS defense,coalesce((state->>'transferId')::uuid,corporation_id) AS sequence
    FROM wave1_training WHERE state->>'phase'='transferring' AND (state->>'due')::bigint <= $1
    UNION ALL SELECT corporation_id,NULL,closes_ms,id,leader,NULL,id FROM wave1_auction_lots
    WHERE status='open' AND leader IS NOT NULL AND closes_ms<=$1
    UNION ALL SELECT o.company,coalesce(d.attacker,b.company)::text,o.due_ms,NULL,NULL,o.id,o.sequence_id FROM wave1_defense_ops o
    LEFT JOIN wave1_detected_sessions d ON d.id=o.detection LEFT JOIN wave1_backdoors b ON b.id=o.backdoor WHERE o.outcome='pending' AND o.due_ms<=$1
    ORDER BY deadline,lot NULLS FIRST,sequence`,[now])).rows;
  for(const entry of deliveries) {
    const at=Number(entry.deadline);
    if(entry.defense) {
      if(entry.victim) await settleCompany(c,entry.victim,at,{deferDelivery:true});
      await settleCompany(c,entry.corporation_id,at,{deferDelivery:true,defenseDue:entry.defense});
    } else if(entry.lot) {
      await settleCompany(c,entry.corporation_id,at);
      await settleCompany(c,entry.buyer,at);
      await awardLot(c,entry.lot,at);
    } else {
      if(entry.victim) await settleCompany(c,entry.victim,at,{deferDelivery:true});
      await settleCompany(c,entry.corporation_id,at);
    }
  }
  if(options.offer) {
    const prior=(await c.query("SELECT leader,corporation_id,closes_ms FROM wave1_auction_lots WHERE id=$1 AND status='open'",[options.offer.lotId])).rows[0];
    if(prior && !prior.leader && Number(prior.closes_ms)<=now && prior.corporation_id!==id)
      await settleCompany(c,prior.corporation_id,now);
    if(options.offer.action==='bid' && prior?.leader && prior.leader!==id) await settleCompany(c,prior.leader,now);
  }
  const raid=await trainingState(c,id);
  if(options.sale?.action==='accept' || options.sale?.action==='preview') {
    const offer=(await c.query('SELECT seller_corporation_id FROM wave1_sale_proposals WHERE id=$1 AND buyer_corporation_id=$2',[options.sale.proposalId,id])).rows[0];
    if(offer) {
      for(const company of [offer.seller_corporation_id,id].sort()) await settleCompany(c,company,now);
    }
    return acceptSale(c,id,options.actorId,options.sale,now,saleNow,options.fail);
  }
  if(raid.target && options.actorId) await settleCompany(c,raid.target,now);
  return settleCompany(c,id,now,{...options,saleNow});
}

async function settleCompany(c,id,now,{newMode,actorId,command,recovery,offer,purchase,funding,sale,saleNow,fail,deferDelivery=false,defenseDue}={}) {
  const row = (await c.query(`SELECT w.*,c.credits,n.status AS storage_status,EXISTS(SELECT 1 FROM wave1_auction_lots l WHERE l.corporation_id=w.corporation_id AND l.status='open' AND l.leader IS NOT NULL) AS has_winner FROM wave1_companies w JOIN corporations c ON c.id=w.corporation_id LEFT JOIN nodes n ON n.id=w.storage_id
    WHERE w.corporation_id=$1 FOR UPDATE OF w,c`,[id])).rows[0];
  if (!row) return null;
  if (newMode) {
    const member=await waveMember(c,id,actorId);
    if(!member?.canSpend) fail(403,'ROLE_REQUIRED','Режим меняет директор, и. о., заместитель или бухгалтер');
  }
  let bill=Number(row.next_bill), storage=Number(row.next_storage), balance=BigInt(row.credits);
  const meters=await loadMeters(c,row);
  const supports=meters.filter(m=>m.kind==='support');
  const storageLevel=meters.find(m=>m.id===row.storage_id)?.level??1;
  const capacity=storageTerms(storageLevel).capacity;
  const raid=await trainingState(c,id);
  await checkBackdoorSession(c,row,meters,raid);
  const obligations=(await c.query(`SELECT id,debt_due,assumed_debt,NULL::uuid AS sale_node FROM wave1_auction_lots WHERE leader=$1 AND debt_status='pending'
    UNION ALL SELECT proposal,due_ms,amount,node_id FROM wave1_due_sale_debts WHERE buyer=$1 ORDER BY debt_due,id`,[id])).rows;
  const before=JSON.stringify(row);
  const reservedCredits=BigInt(row.reserved_credits);
  // A sold lot owns both the one-time entitlement and its durable completion notice.
  const kit = !meters.length && !row.debt && !row.storage_frozen
    ? (await c.query(`SELECT id,kit_goal,kit_saving,kit_reached_ms FROM wave1_auction_lots
        WHERE corporation_id=$1 AND status='sold' AND kit_eligible AND NOT kit_used
        ORDER BY transferred_ms DESC,id LIMIT 1 FOR UPDATE`,[id])).rows[0] : null;
  async function saveForKit(at) {
    if(!kit?.kit_saving || row.debt || row.storage_frozen || meters.length) return;
    const goal=BigInt(kit.kit_goal);
    const missing=goal-(balance-reservedCredits);
    if(missing>0n && row.external_data>0) {
      const price=BigInt(profile.external.sale_price);
      const needed=(missing+price-1n)/price;
      const units=Number(needed<BigInt(row.external_data)?needed:BigInt(row.external_data));
      row.external_data-=units;
      const revenue=units*profile.external.sale_price;
      balance+=BigInt(revenue);
      await ledger(c,id,'GATEWAY_SALE',revenue,balance,row.gateway_id,randomUUID());
    }
    if(balance-reservedCredits>=goal) {
      kit.kit_saving=false;
      kit.kit_reached_ms=at;
      await c.query('UPDATE wave1_auction_lots SET kit_saving=false,kit_reached_ms=$2 WHERE id=$1',[kit.id,at]);
    }
  }
  async function redeemGateway(at) {
    if(!['blocked','minimum','unsold'].includes(row.auction_state)||!row.debt) return;
    let needed=row.debt;
    if(row.auction_state==='minimum') {
      const t=await lotTerms(c,row,meters);
      // debt <= floor((75% of basis - fractional closing fee)/2).
      const ceiling=BigInt(t.invested)*3n/4n-BigInt(t.carry);
      const viable=ceiling>=2n?Number(ceiling/2n):0;
      needed=Math.max(0,row.debt-viable);
    }
    const units=Math.min(needed,row.external_data);
    if(units) {
      const key=row.auction_case+':'+at+':'+row.debt;
      row.external_data-=units;row.debt-=units;
      await repayNodeArrears(c,id,units);
      await ledger(c,id,'GATEWAY_SALE',units,balance+BigInt(units),row.gateway_id,key);
      await ledger(c,id,'UPKEEP_REPAYMENT',-units,balance,row.gateway_id,key);
    }
    if(!row.debt) clearCase(row);
    else if(row.auction_state==='minimum' && units===needed) await publishLot(c,row,meters,at,null,'minimum_paid');
  }
  async function gatewayTick() {
    row.external_data=Math.min(profile.external.capacity,row.external_data+profile.external.production_hour);
    await redeemGateway(bill);
    await saveForKit(bill);
    bill+=hour;
  }
  for (;;) {
    const raidTime=deferDelivery && raid.phase==='transferring'?Infinity:nextTrainingTime(raid);
    const invoiceTime=row.auction_state==='open'?Infinity:nextInvoice(meters);
    const deadline=row.has_winner||row.auction_due===null||(row.storage_frozen&&row.auction_state!=='open')?Infinity:Number(row.auction_due);
    const extraTime=Math.min(...meters.filter(m=>m.cycle!==null&&m.since!==null).map(m=>m.cycle));
    const debtTime=obligations.length?Number(obligations[0].debt_due):Infinity;
    const next=Math.min(bill,row.online?storage:Infinity,raidTime,invoiceTime,deadline,extraTime,debtTime);
    if(next>now) break;
    if(next===deadline) {
      // The hour ending at the deadline still belongs to the previous repayment policy.
      if(bill===deadline) await gatewayTick();
      await advanceCase(c,row,meters,next);
    } else if(next===raidTime) {
      await finishTraining(c,row,raid,raidTime,meters);
    } else if (row.online && next===storage) {
      const {units,income}=storageCycle(row,raid.reserved,storageLevel);
      if(units>0) await depositCorporate(c,id,units,storage,'PRODUCTION');
      if(units<0) {
        await withdraw(c,id,-units);
        balance+=BigInt(income);
        await ledger(c,id,'STORAGE_INCOME',income,balance,row.storage_id,storage);
      }
      if(units && row.recovery_pending && !row.debt && row.protection_until===null) {
        row.protection_until=storage+profile.recovery.protection_hours*hour;
        row.recovery_pending=false;
        await cancelProtectedTransfers(c,id,raid);
      }
      storage+=hour;
    } else if(next===extraTime) {
      for(const m of meters.filter(m=>m.cycle===next&&m.since!==null)) {
        const state={stored_data:m.units,mode:row.mode,auto_sell:m.selling};
        const {income}=storageCycle(state,0,m.level);
        m.units=state.stored_data;m.selling=state.auto_sell;m.cycle+=hour;m.dirty=true;
        if(income) {
          balance+=BigInt(income);
          await ledger(c,id,'STORAGE_INCOME',income,balance,m.id,next);
        }
      }
    } else if(next===debtTime) {
      const obligation=obligations.shift(), amount=BigInt(obligation.assumed_debt);
      const paid=balance-reservedCredits>=amount;
      if(paid) balance-=amount;
      else {
        row.debt+=Number(amount);
        if(!row.auction_case) beginCase(row,next);
        stopMeters(meters,next);row.online=false;
        row.recovery_pending=row.protection_until===null;
      }
      if(obligation.sale_node) {
        await c.query('UPDATE wave1_sale_debts SET status=$2 WHERE proposal=$1',[obligation.id,paid?'paid':'overdue']);
        if(!paid) await addNodeArrears(c,id,obligation.sale_node,String(amount));
        await ledger(c,id,paid?'SALE_DEBT_PAYMENT':'SALE_DEBT_OVERDUE',paid?-amount:0n,balance,obligation.id,next);
      } else {
        await c.query('UPDATE wave1_auction_lots SET debt_status=$2 WHERE id=$1',[obligation.id,paid?'paid':'overdue']);
        await auctionEntry(c,id,obligation.id,paid?'LOT_DEBT_PAYMENT':'LOT_DEBT_OVERDUE',paid?-amount:0n,balance,next);
      }
    } else if(next===invoiceTime) {
      let missed=false;
      for(const meter of meters.filter(m=>m.due===next&&(m.since!==null||m.accrued>=hour))) {
        const fee=invoice(meter,next);
        if(!fee) continue;
        if(balance-reservedCredits>=BigInt(fee)) {
          balance-=BigInt(fee);
          await ledger(c,id,'NODE_UPKEEP',-fee,balance,meter.id,next);
        } else {
          row.debt+=fee;missed=true;
          await addNodeArrears(c,id,meter.id,fee);
          await ledger(c,id,'UPKEEP_DEBT',0,balance,meter.id,next);
        }
      }
      if(missed) {
        if(!row.auction_case) beginCase(row,next);
        stopMeters(meters,next);
        row.online=false;
        row.recovery_pending=row.protection_until===null;
      }
    } else {
      await gatewayTick();
      // A missed invoice or an auction deadline can make a full buffer spendable again.
      const nextChange=Math.min(invoiceTime,debtTime,deadline);
      const skipThrough=Math.min(now,nextChange-1);
      if(row.external_data===profile.external.capacity && bill<=skipThrough)
        bill+=hour*(1+Math.floor((skipThrough-bill)/hour));
    }
  }
  // Past gateway ticks use the plan in force then. A plan edit settles the current buffer after applying the command.
  if(!['kit-save','kit-stop'].includes(recovery?.action)) await saveForKit(now);
  if(row.debt&&!row.auction_case) beginCase(row,now);
  if(newMode && row.auction_state==='open') fail(409,'ASSETS_LOCKED','Узлы выставлены на торги');
  if (newMode && row.mode!==newMode) {
    if(newMode==='auto') {await spendAction(c,actorId,now,fail);row.auto_sell=row.stored_data>=profile.data.auto_high;}
    row.mode=newMode; storage=now+hour;
  }
  let receipt;
  if(recovery) {
    const member=await waveMember(c,id,actorId);
    if(!member?.canSpend) fail(403,'ROLE_REQUIRED','Нужны полномочия руководителя или бухгалтера');
    const {action,requestId,amount=null,node=null}=recovery;
    const payload={action,amount,node};
    if(['kit','kit-save','kit-stop'].includes(action) && member.role!=='OWNER' && !member.actingDirector)
      fail(403,'OWNER_REQUIRED','Решение принимает владелец');
    if(action==='kit') payload.auto=recovery.auto===true;
    if(['publish','restore','minimum'].includes(action)) payload.caseId=recovery.caseId??null;
    const prior=(await c.query('SELECT actor,payload,result FROM wave1_recovery_receipts WHERE corporation_id=$1 AND request_id=$2',[id,requestId])).rows[0];
    if(prior) {
      if(prior.actor!==actorId||Object.keys(payload).some(k=>payload[k]!==prior.payload[k])) fail(409,'REPLAY_CONFLICT','Ключ занят другой операцией');
      receipt=prior.result;
    } else {
      let lotId;
      if(['publish','restore','minimum'].includes(action)) {
        if(member.role!=='OWNER'&&!member.actingDirector) fail(403,'OWNER_REQUIRED','Решение принимает владелец');
        if(!row.debt || !row.auction_case || payload.caseId!==row.auction_case)
          fail(409,'CASE_CLOSED','Дело закрыто или изменилось');
        if(row.storage_frozen) fail(409,'ASSETS_LOCKED','Активы уже заблокированы');
        if(action==='restore') {
          if(row.auction_state!=='awaiting') fail(409,'DECISION_TAKEN','Срок восстановления уже определён');
          row.auction_state='recovering';row.auction_due=now+48*hour;
        } else if(action==='minimum') {
          if(row.auction_state!=='blocked') fail(409,'LOT_NOT_BLOCKED','Лот не заблокирован долгом');
          row.auction_state='minimum';await redeemGateway(now);
        } else {
          lotId=await publishLot(c,row,meters,now,actorId,'owner');
        }
      } else if(action==='sell') {
        if(!Number.isInteger(amount)||amount<1||amount>row.external_data) fail(409,'GATEWAY_STOCK','Недостаточно данных в буфере шлюза');
        await spendAction(c,actorId,now,fail);
        row.external_data-=amount;
        const revenue=amount*profile.external.sale_price;
        balance+=BigInt(revenue);
        await ledger(c,id,'GATEWAY_SALE',revenue,balance,row.gateway_id,requestId);
      } else if(action==='pay') {
        if(row.storage_frozen) fail(409,'ASSETS_LOCKED','Активы заблокированы');
        if(!row.debt||balance-reservedCredits<BigInt(row.debt)) fail(409,'DEBT_PAYMENT','Для полной оплаты нужны свободные кредиты');
        balance-=BigInt(row.debt);
        await ledger(c,id,'UPKEEP_REPAYMENT',-row.debt,balance,row.gateway_id,requestId);
        await c.query('DELETE FROM wave1_node_arrears WHERE company=$1',[id]);
        row.debt=0;clearCase(row);
      } else if(action==='kit-save'||action==='kit-stop') {
        if(!kit||kit.id!==node||row.debt||row.storage_frozen) fail(409,'KIT_UNAVAILABLE','Право на комплект недоступно');
        if(action==='kit-save') {
          if(!Number.isSafeInteger(amount)||amount<1800) fail(400,'KIT_GOAL','Цель должна быть целым числом от 1 800');
          if(kit.kit_reached_ms==null || BigInt(kit.kit_goal)!==BigInt(amount)) {
            kit.kit_goal=String(amount);kit.kit_saving=true;kit.kit_reached_ms=null;
            await c.query('UPDATE wave1_auction_lots SET kit_goal=$2,kit_saving=true,kit_reached_ms=NULL WHERE id=$1',[node,amount]);
            await saveForKit(now);
          }
        } else {
          kit.kit_saving=false;
          await c.query('UPDATE wave1_auction_lots SET kit_saving=false WHERE id=$1',[node]);
        }
      } else if(action==='kit') {
        if(!kit||kit.id!==node||row.debt||row.storage_frozen||balance-reservedCredits<1800n)
          fail(409,'KIT_UNAVAILABLE','Для комплекта нужны свободные 1 800 кредитов и погашенный долг');
        const right=await c.query("UPDATE wave1_auction_lots SET kit_used=true,kit_saving=false WHERE id=$1 AND corporation_id=$2 AND status='sold' AND kit_eligible AND NOT kit_used",[node,id]);
        if(!right.rowCount) fail(409,'KIT_USED','Право на комплект недоступно');
        if(payload.auto) await spendAction(c,actorId,now,fail);
        row.gpu_id=randomUUID();row.storage_id=randomUUID();
        for(const [kind,key,label,type,price] of [['gpu',row.gpu_id,'GPU L1','INFRASTRUCTURE',1000],['storage',row.storage_id,'Хранилище L1','INFORMATION',800]]) {
          await c.query(`INSERT INTO nodes(id,corporation_id,owner_type,name,server_type,difficulty,parent_node_id,is_gateway,visibility)
            VALUES($1,$2,'PLAYER',$3,$4,1,$5,false,'BEHIND_GATEWAY')`,[key,id,label,type,row.gateway_id]);
          meters.push({id:key,kind,due:now+hour,since:now,accrued:0,units:0,cycle:null,selling:false,fresh:true});
          balance-=BigInt(price);await ledger(c,id,'SERVER_PURCHASE',-price,balance,key,requestId);
        }
        row.online=true;row.mode=payload.auto?'auto':'accumulate';row.auto_sell=false;storage=now+hour;
      } else if(action==='unload') {
        const source=meters.find(m=>m.id===node&&m.kind==='storage'&&m.id!==row.storage_id);
        if(!source||source.since===null||!row.online||row.storage_frozen||!Number.isInteger(amount)||amount<=0||amount>source.units||amount+row.stored_data+raid.reserved>capacity)
          fail(409,'STORAGE_TRANSFER','Проверьте доступность хранилищ, количество и свободное место');
        await spendAction(c,actorId,now,fail);source.units-=amount;source.dirty=true;
        row.stored_data+=amount;await depositCorporate(c,id,amount,now,'LOT_UNLOAD');
      } else if(action==='stop-support') {
        const m=meters.find(m=>m.id===node && m.kind==='support');
        if(!m || m.since===null || row.storage_frozen) fail(409,'SUPPORT_UNAVAILABLE','Поддержка уже выключена или недоступна');
        await spendAction(c,actorId,now,fail);
        stopMeters([m],now);
      } else if(action==='start') {
        const m=meters.find(m=>m.id===node);
        if(!m||m.since!==null||row.debt||row.storage_frozen) fail(409,'START_UNAVAILABLE','Проверьте долг, состояние и принадлежность узла');
        if(m.kind!=='gpu' && !meters.some(m=>m.kind==='gpu'&&m.since!==null)) fail(409,'GPU_REQUIRED','Сначала включите GPU');
        const target=(await c.query('SELECT status,corporation_id FROM nodes WHERE id=$1 FOR UPDATE',[node])).rows[0];
        if(target?.status!=='AVAILABLE'||target.corporation_id!==id) fail(409,'NODE_UNAVAILABLE','Узел недоступен');
        await spendAction(c,actorId,now,fail);
        startMeter(m,now);
        if(m.id===row.storage_id){row.online=true;storage=now+hour;}
        else if(m.kind==='storage'){m.cycle=now+hour;m.selling=m.units>=profile.data.auto_high;}
      } else fail(400,'INVALID_ACTION','Неизвестная операция восстановления');
      receipt={action,lotId,auctionState:row.auction_state,credits:String(balance),debt:row.debt,externalData:row.external_data,online:row.online};
      await c.query('INSERT INTO wave1_recovery_receipts VALUES($1,$2,$3,$4,$5)',[id,requestId,actorId,payload,receipt]);
    }
  }
  if (balance!==BigInt(row.credits)) await c.query('UPDATE corporations SET credits=$2 WHERE id=$1',[id,balance.toString()]);
  row.credits=String(balance);
  row.next_bill=String(bill);row.next_storage=String(storage);
  if(JSON.stringify(row)!==before) {
    await c.query(`UPDATE wave1_companies SET stored_data=$2,external_data=$3,mode=$4,online=$5,debt=$6,next_bill=$7,next_storage=$8,auto_sell=$9,
      recovery_pending=$10,protection_until=$11,auction_case=$12,auction_state=$13,auction_due=$14,storage_frozen=$15,gpu_id=$16,storage_id=$17 WHERE corporation_id=$1`,
      [id,row.stored_data,row.external_data,row.mode,row.online,row.debt,bill,storage,row.auto_sell,row.recovery_pending,row.protection_until,row.auction_case,row.auction_state,row.auction_due,row.storage_frozen,row.gpu_id,row.storage_id]);
  }
  await saveMeters(c,id,meters);
  await checkBackdoorSession(c,row,meters,raid);
  if(defenseDue) return finishDefense(c,defenseDue,now,row.online && scanPower(meters)>=5);
  if(!row.debt && before!==JSON.stringify(row))
    await c.query("UPDATE wave1_auction_lots SET debt_status='paid' WHERE leader=$1 AND debt_status='overdue'",[id]);
  if(purchase?.kind==='replacement') return buyReplacement(c,row,meters,now,actorId,purchase,fail,ledger);
  if(purchase) return buySupport(c,row,meters,now,actorId,purchase,fail,raid,obligations);
  if(sale) return saleCommand(c,row,meters,actorId,sale,saleNow,fail);
  if(funding) return fundEquipment(c,row,meters,now,actorId,funding,fail,ledger);
  if(offer) {
    const member=await waveMember(c,id,actorId);
    return bid(c,row,meters,now,actorId,offer,fail,member?.canSpend);
  }
  if(receipt) return receipt;
  if(command) {
    if(['scan-network','revoke-session','remove-backdoor','cancel-defense'].includes(command.action))
      return startDefense(c,row,actorId,command,now,meters,raid,fail);
    return (await trainingCommand(c,row,raid,actorId,command,now,fail,row.stored_data,capacity,meters)) ?? {ok:true};
  }
  const training=actorId ? await trainingView(c,row,actorId,now,raid) : null;
  if(training && (training.netrunner || training.canSpend)) training.backdoors=await backdoorFleet(c,row,meters,raid);
  const recoveryView=actorId?preview(row,meters,now,raid.reserved):null;
  if(recoveryView && !row.storage_id) {
    const sale=await replacementSale(c,row,meters);
    if(sale) recoveryView.replacement={sale,price:profile.servers.storage.P};
  }
  if(recoveryView) recoveryView.storageUpgrade=equipmentUpgradePreview(row.storage_id,meters);
  if(recoveryView) for(const n of recoveryView.nodes.filter(n=>!n.primary)) n.upgrade=equipmentUpgradePreview(n.id,meters);
  if(recoveryView) recoveryView.storageForecast=storageForecast(row,meters,now,raid.reserved,
    await projectedDelivery(c,row,raid),obligations);
  if(recoveryView) for(const target of recoveryView.nodes.filter(n=>n.kind==='support'&&!n.on)) {
    const optional=preview(row,meters,now,raid.reserved,target.id);
    target.withSupport={required:optional.required,dayCost:optional.dayCost};
  }
  const auction=actorId?{caseId:row.auction_case,state:row.auction_state,due:row.auction_due,kit:kit?.id??null,kitSaving:kit?{target:kit.kit_goal,active:kit.kit_saving,reachedAt:kit.kit_reached_ms}:null,lots:await publicLots(c,now),deals:(await c.query(`SELECT id,corporation_id,leader,price,assumed_debt,debt_due,debt_status,assets
    FROM wave1_auction_lots WHERE status='sold' AND (corporation_id=$1 OR leader=$1) ORDER BY transferred_ms DESC,id LIMIT 30`,[id])).rows}:null;
  const sales=actorId?await saleView(c,row,meters,actorId,saleNow):null;
  return {training,auction,sales,reservedCredits:String(reservedCredits),recovery:recoveryView,occupied:row.stored_data,reserved:raid.reserved,corporationId:id,credits:balance.toString(),storedData:row.stored_data,externalData:row.external_data,mode:row.mode,autoSell:row.auto_sell,supportCount:supports.length,supportPurchase:supportPrice(meters),online:row.online,debt:row.debt};
}

async function buySupport(c,row,meters,now,actor,{requestId,action,quote},fail,raid,obligations) {
  const id=row.corporation_id;
  const rights=await waveMember(c,id,actor);
  if(!rights?.canSpend) fail(403,'ROLE_REQUIRED','Для покупки нужны полномочия директора, заместителя или бухгалтера');
  const receipt=(await c.query('SELECT actor,payload,result FROM wave1_recovery_receipts WHERE corporation_id=$1 AND request_id=$2',[id,requestId])).rows[0];
  if(receipt) {
    if(receipt.actor!==actor||receipt.payload.action!=='buy-support') fail(409,'REPLAY_CONFLICT','Ключ занят другой операцией');
    return {...receipt.result,created:false};
  }
  const prior=(await c.query('SELECT node_id FROM wave1_support WHERE corporation_id=$1 AND request_id=$2',[id,requestId])).rows[0];
  if(prior) return {...prior,created:false};
  const {price,data}=supportPrice(meters);
  if(row.storage_frozen) fail(409,'ASSETS_LOCKED','Узлы выставлены на торги');
  if(!row.online) fail(409,'CORPORATE_DATA_REQUIRED','Корпоративное хранилище отключено');
  const free=BigInt(row.credits)-BigInt(row.reserved_credits);
  const {managed,member}=await activePayroll(c,id,actor);
  const workPay=managed?member.purchase_pay:0;
  const required=BigInt(price)+BigInt(workPay);
  const after=free-required;
  if(row.stored_data<data || after<0n) {
    const missing=[];
    if(row.stored_data<data) missing.push(`Не хватает ${data-row.stored_data} ед. данных (нужно ${data}, доступно ${row.stored_data}).`);
    if(after<0n) missing.push(`Не хватает ${-after} кр. (нужно ${required}, свободно ${free}).`);
    const code=row.stored_data<data?'CORPORATE_DATA_REQUIRED':free<BigInt(price)?'NOT_ENOUGH_CREDITS':'PAYROLL_FUNDS';
    fail(409,code,missing.join(' '));
  }
  const limit=(await c.query('SELECT server_slot_limit,(SELECT count(*) FROM nodes WHERE corporation_id=$1) AS nodes FROM corporations WHERE id=$1',[id])).rows[0];
  if(Number(limit.nodes)>=limit.server_slot_limit) fail(409,'SERVER_LIMIT','Нет места для нового сервера');
  if(action) {
    const fleet=[{kind:'support',level:1,since:now,due:now+hour,accrued:0,cycle:null},...meters];
    const dayCost=upkeepForNextDay(fleet,now);
    const {rows:[queue]}=await c.query(`SELECT count(*)::int AS requests FROM wave1_memory_requests r
      JOIN corporation_memberships m ON m.id=r.membership_id
      WHERE m.corporation_id=$1 AND m.status='ACTIVE' AND r.status='pending'`,[id]);
    const history=await c.query(`SELECT game_ms,amount FROM wave1_training_events
      WHERE source_id=$1 AND kind='TRANSFER' AND amount>0 AND game_ms>$2 AND game_ms<=$3 ORDER BY game_ms,id`,[id,now-24*hour,now]);
    const losses=history.rows.map(l=>({at:Number(l.game_ms)+24*hour,units:l.amount}));
    const postPurchase={...row,credits:String(after+BigInt(row.reserved_credits)),stored_data:row.stored_data-data};
    const {budget}=storageForecast(postPurchase,fleet,now,raid.reserved,await projectedDelivery(c,row,raid),obligations,
      {requests:queue.requests,losses});
    const preview={price,data,workPay,freeAfter:String(after),dayCost,missing:String(after<BigInt(dayCost)?BigInt(dayCost)-after:0n),budget};
    const version=createHash('sha256').update(JSON.stringify(preview)).digest('hex');
    if(action==='preview'||quote!==version) return {preview,quote:version};
  }
  const node=randomUUID();
  await spendAction(c,actor,now,fail);
  await withdraw(c,id,data);
  await c.query('UPDATE wave1_companies SET stored_data=stored_data-$2 WHERE corporation_id=$1',[id,data]);
  const balance=BigInt(row.credits)-BigInt(price);
  await c.query('UPDATE corporations SET credits=$2 WHERE id=$1',[id,balance.toString()]);
  await c.query(`INSERT INTO nodes(id,corporation_id,owner_type,name,server_type,difficulty,parent_node_id,visibility)
    SELECT $2,$1,'PLAYER','Поддержка L1','INFRASTRUCTURE',1,gateway_id,'BEHIND_GATEWAY' FROM wave1_companies WHERE corporation_id=$1`,[id,node]);
  await c.query('INSERT INTO wave1_support VALUES($1,$2,$3,$4)',[node,id,requestId,now+hour]);
  await ledger(c,id,'SERVER_PURCHASE',-price,balance,node,requestId);
  await c.query('INSERT INTO wave1_recovery_receipts VALUES($1,$2,$3,$4,$5)',[id,requestId,actor,{action:'buy-support'},{node_id:node}]);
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
