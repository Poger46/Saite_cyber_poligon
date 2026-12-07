export async function depositCorporate(c,id,amount,time,kind) {
  if(amount) await c.query(`INSERT INTO wave1_training_events(corporation_id,kind,game_ms,amount,personal,corporate_remaining)
    VALUES($1,$2,$3,$4,0,$4)`,[id,kind,time,amount]);
}

// Each storage belongs to one wave-one company. Events are also its dated inventory lots.
export async function withdraw(c,id,amount,includePersonal=false) {
  const {rows}=await c.query(`SELECT id,remaining,corporate_remaining,player_id FROM wave1_training_events
    WHERE corporation_id=$1 AND (corporate_remaining>0 OR ($2 AND remaining>0)) ORDER BY game_ms,id FOR UPDATE`,[id,includePersonal]);
  const debits=[];
  let left=amount, corporate=0;
  for(const lot of rows) {
    if(!left) break;
    const personal=includePersonal?Math.min(left,lot.remaining):0;
    const company=Math.min(left-personal,lot.corporate_remaining);
    await c.query('UPDATE wave1_training_events SET remaining=remaining-$2,corporate_remaining=corporate_remaining-$3 WHERE id=$1',[lot.id,personal,company]);
    debits.push({lot:lot.id,owner:lot.player_id,personal,company});
    corporate+=company;
    left-=personal+company;
  }
  if(left) throw new Error('Storage balance differs from its lots');
  return {debits,corporate};
}

export async function targetInventory(c,attacker,victim,now,pvp) {
  const {rows:[row]}=await c.query(`SELECT v.stored_data,v.online,v.born_ms,a.born_ms AS attacker_born,
    (SELECT coalesce(sum(remaining),0) FROM wave1_training_events WHERE corporation_id=v.corporation_id AND remaining>0) AS personal,
    (SELECT coalesce(sum(amount),0) FROM wave1_training_events WHERE source_id=v.corporation_id AND game_ms>$3) AS taken,
    (SELECT coalesce(sum((state->>'reserved')::int),0) FROM wave1_training WHERE state->>'phase'='transferring' AND state->>'target'=$2::text) AS held
    FROM wave1_companies a,wave1_companies v WHERE a.corporation_id=$1 AND v.corporation_id=$2::uuid`,[attacker,victim,now-pvp.quota_window_seconds*1000]);
  if(!row||victim===attacker) return null;
  const age=now-Number(row.born_ms), immature=Math.min(age,now-Number(row.attacker_born))<pvp.new_corporation_no_economic_pvp_hours*3600000;
  const cap=age<pvp.novice_until_hours*3600000?pvp.novice_loss_rolling_24h:pvp.normal_loss_rolling_24h;
  return {stock:row.online?row.stored_data+Number(row.personal):0,protected:immature,cap,allowance:immature?0:Math.max(0,cap-Number(row.taken)-Number(row.held))};
}
