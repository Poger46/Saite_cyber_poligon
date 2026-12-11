export async function depositCorporate(c,id,amount,time,kind) {
  if(amount) await c.query(`INSERT INTO wave1_training_events(corporation_id,kind,game_ms,amount,personal,corporate_remaining)
    VALUES($1,$2,$3,$4,0,$4)`,[id,kind,time,amount]);
}

// Each storage belongs to one wave-one company. Events are also its dated inventory lots.
export async function withdraw(c,id,amount) {
  const {rows}=await c.query(`SELECT id,corporate_remaining,player_id FROM wave1_training_events
    WHERE corporation_id=$1 AND corporate_remaining>0 ORDER BY game_ms,id FOR UPDATE`,[id]);
  const debits=[];
  let left=amount;
  for(const lot of rows) {
    if(!left) break;
    const company=Math.min(left,lot.corporate_remaining);
    await c.query('UPDATE wave1_training_events SET corporate_remaining=corporate_remaining-$2 WHERE id=$1',[lot.id,company]);
    debits.push({lot:lot.id,owner:lot.player_id,personal:0,company});
    left-=company;
  }
  if(left) throw new Error('Storage balance differs from its lots');
  return {debits,corporate:amount};
}

export async function targetInventory(c,attacker,victim,now,pvp) {
  const {rows:[row]}=await c.query(`SELECT v.storage_id,v.stored_data,v.online,v.born_ms,a.born_ms AS attacker_born,v.protection_until AS victim_protection,a.protection_until AS attacker_protection,
    (SELECT coalesce(sum(amount),0) FROM wave1_training_events WHERE source_id=v.corporation_id AND game_ms>$3) AS taken,
    (SELECT coalesce(sum((state->>'reserved')::int),0) FROM wave1_training WHERE state->>'phase'='transferring' AND state->>'target'=$2::text) AS held
    FROM wave1_companies a,wave1_companies v WHERE a.corporation_id=$1 AND v.corporation_id=$2::uuid`,[attacker,victim,now-pvp.quota_window_seconds*1000]);
  if(!row||victim===attacker) return null;
  const age=now-Number(row.born_ms), immature=Math.min(age,now-Number(row.attacker_born))<pvp.new_corporation_no_economic_pvp_hours*3600000;
  const protectedNow=immature||Math.max(Number(row.victim_protection),Number(row.attacker_protection))>now;
  const cap=age<pvp.novice_until_hours*3600000?pvp.novice_loss_rolling_24h:pvp.normal_loss_rolling_24h;
  return {storage:row.storage_id,stock:row.online?row.stored_data:0,protected:protectedNow,cap,allowance:protectedNow?0:Math.max(0,cap-Number(row.taken)-Number(row.held))};
}
