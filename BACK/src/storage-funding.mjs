import {equipmentUpgradePreview,finishEquipmentUpgrade,saveMeters} from './recovery.mjs';
import {waveMember} from './wave1-authority.mjs';
import {withdraw} from './storage-lots.mjs';
import {spendAction} from './wave1-training.mjs';

// settle() holds the world, corporation and treasury locks for this transaction.
export async function fundEquipment(c,row,meters,now,actor,cmd,fail,ledger) {
  const id=row.corporation_id;
  const {requestId,node,credits,data,priceCredits,priceData,previousCredits,previousData}=cmd;
  // Keep the original receipt discriminator so pre-existing requests remain replayable.
  const payload={action:cmd.equipment?'fund-equipment':'fund-storage-l2',node,credits,data,priceCredits,priceData,previousCredits,previousData};
  if(![credits,data,priceCredits,priceData,previousCredits,previousData].every(n=>Number.isSafeInteger(n)&&n>=0)||(!credits&&!data))
    fail(400,'INVALID_FUNDING','Введите ненулевой взнос целыми кредитами или данными');
  const prior=(await c.query('SELECT actor,payload,result FROM wave1_recovery_receipts WHERE corporation_id=$1 AND request_id=$2',[id,requestId])).rows[0];
  if(prior) {
    if(prior.actor!==actor||Object.keys(payload).some(k=>payload[k]!==prior.payload[k])) fail(409,'REPLAY_CONFLICT','Этот ключ уже использован для другой операции');
    return {receipt:prior.result,install:false};
  }
  if(!(await waveMember(c,id,actor))?.canSpend) fail(403,'ROLE_REQUIRED','Для взноса нужны полномочия на расход ресурсов компании');
  const meter=meters.find(m=>m.id===node&&(cmd.equipment||m.kind==='storage'));
  if(!meter) fail(409,'LEVEL_CHANGED','Обновите карточку узла: уровень или владелец изменился');
  if(row.storage_frozen && row.auction_state==='open') fail(409,'ASSETS_LOCKED','Оборудование выставлено на торги. Взносы приостановлены до закрытия лота.');
  if(!row.online||row.storage_frozen||row.debt||row.storage_status!=='AVAILABLE') fail(409,'STORAGE_UNAVAILABLE','Для взноса нужно работающее хранилище компании без блокировки');
  const available=await c.query("SELECT id FROM nodes WHERE id=$1 AND corporation_id=$2 AND status='AVAILABLE' FOR UPDATE",[node,id]);
  if(!available.rowCount) fail(409,'STORAGE_UNAVAILABLE','Узел недоступен');
  const quote=equipmentUpgradePreview(node,meters);
  const fundedCredits=quote.paidCredits??0,fundedData=quote.paidData??0;
  if(quote.credits!==priceCredits||quote.data!==priceData||fundedCredits!==previousCredits||fundedData!==previousData)
    fail(409,'FUNDING_CHANGED','Цена или внесённая сумма изменилась. Проверьте обновлённую карточку');
  if(credits>priceCredits-fundedCredits||data>priceData-fundedData) fail(409,'EXCESS_FUNDING','Взнос превышает остаток проекта');
  const balance=BigInt(row.credits)-BigInt(credits);
  if(balance<BigInt(row.reserved_credits)||data>row.stored_data) fail(409,'FUNDING_RESOURCES','Не хватает свободных кредитов или корпоративных данных');
  const project={credits:priceCredits,data:priceData,paidCredits:fundedCredits+credits,paidData:fundedData+data};
  const complete=project.paidCredits===priceCredits && project.paidData===priceData;
  if(complete) await spendAction(c,actor,now,fail);
  if(data) {
    await withdraw(c,id,data);
    await c.query('UPDATE wave1_companies SET stored_data=stored_data-$2 WHERE corporation_id=$1',[id,data]);
  }
  if(credits) await c.query('UPDATE corporations SET credits=$2 WHERE id=$1',[id,balance.toString()]);
  await ledger(c,id,meter.kind==='storage'?'STORAGE_CONTRIBUTION':'EQUIPMENT_CONTRIBUTION',-credits,balance,node,requestId);
  if(complete) {
    finishEquipmentUpgrade(meter,now);
    await saveMeters(c,id,[meter]);
    const label={storage:'Хранилище',gpu:'GPU',support:'Поддержка'}[meter.kind];
    await c.query('UPDATE nodes SET name=$2 WHERE id=$1 AND name=$3',
      [node,`${label} L${meter.level}`,`${label} L${quote.current.level}`]);
  }
  await c.query('UPDATE wave1_meter SET upgrade_project=$2,equipment_level=$3,upgrade_basis=upgrade_basis+$4 WHERE node_id=$1',
    [node,complete?null:project,meter.level,complete?priceCredits:0]);
  const receipt={node,requestId,level:meter.level,complete,...project};
  await c.query('INSERT INTO wave1_recovery_receipts VALUES($1,$2,$3,$4,$5)',[id,requestId,actor,payload,receipt]);
  return {receipt,install:complete};
}
