// Call within the transaction that locked the corporation. Inactive memberships
// never receive new payouts, even when the incident began before departure.
export async function activePayroll(client, corporationId, playerId) {
  const {rows} = await client.query(
    "SELECT * FROM corporation_memberships WHERE corporation_id=$1 AND status='ACTIVE' ORDER BY id",
    [corporationId]
  );
  return {
    managed: rows.length > 1 && rows.some(member => ['OWNER','DEPUTY'].includes(member.role)),
    member: rows.find(member => member.player_id === playerId)
  };
}

export async function awardComponents(client, corporationId, playerId, components, payroll, dataCode) {
  const quantities = new Map();
  for (const component of components) {
    const code = String(component).toUpperCase().slice(0,40);
    quantities.set(code,(quantities.get(code) ?? 0) + 1);
  }
  if (dataCode) quantities.set(dataCode,(quantities.get(dataCode) ?? 0) + 1);
  const distribution = Object.create(null);
  async function add(type,id,code,quantity) {
    if (!id || !quantity) return;
    await client.query(
      'INSERT INTO resource_balances(owner_type,owner_id,resource_code,quantity) VALUES ($1,$2,$3,$4) ON CONFLICT(owner_type,owner_id,resource_code) DO UPDATE SET quantity=resource_balances.quantity+excluded.quantity,updated_at=now()',
      [type,id,code,quantity]
    );
  }
  for (const [code,count] of quantities) {
    let personal = count, treasury = count - Number(code === dataCode);
    if (payroll?.managed) {
      personal = 0;
      const member = payroll.member;
      if (member?.hack_data_pct) {
        const {rows} = await client.query('SELECT remainder FROM payroll_resource_remainders WHERE membership_id=$1 AND resource_code=$2',[member.id,code]);
        const accrued = count * member.hack_data_pct + (rows[0]?.remainder ?? 0);
        personal = Math.floor(accrued / 100);
        await client.query('INSERT INTO payroll_resource_remainders VALUES($1,$2,$3) ON CONFLICT(membership_id,resource_code) DO UPDATE SET remainder=excluded.remainder',[member.id,code,accrued % 100]);
      }
      treasury = count - personal;
    }
    await add('PLAYER',playerId,code,personal);
    await add('CORPORATION',corporationId,code,treasury);
    distribution[code] = {personal,treasury};
  }
  return distribution;
}

export async function payServerWork(client, corp, worker, kind, node, key, fail, ledger) {
  const {managed,member} = await activePayroll(client,corp,worker);
  if (!managed || !member) return;
  const amount = kind === 'purchase' ? member.purchase_pay : member.upgrade_pay;
  if (!amount) return;
  const debit = await client.query('UPDATE corporations SET credits=credits-$2 WHERE id=$1 AND credits-coalesce((SELECT reserved_credits FROM wave1_companies WHERE corporation_id=$1),0) >= $2',[corp,amount]);
  if (!debit.rowCount) fail(409,'PAYROLL_FUNDS','В казне недостаточно кредитов для оплаты работы. Операция отменена.');
  await client.query('UPDATE players SET personal_credits=personal_credits+$2 WHERE id=$1',[worker,amount]);
  await ledger(client,corp,worker,'SERVER_WORK_PAY',-amount,node,'work:'+key,{kind,personalCredits:amount});
}
