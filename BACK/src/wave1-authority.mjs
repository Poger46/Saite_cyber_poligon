// Call inside the same settlement transaction as the protected operation.
export async function waveMember(c,companyId,playerId) {
  const {rows:[member]}=await c.query(`SELECT * FROM (
    SELECT id,player_id,role,accountant,netrunner,count(*) OVER ()::integer AS size,
      bool_or(role='OWNER' OR accountant) OVER () AS permanent_finance,
      bool_or(role IN ('OWNER','DEPUTY') OR accountant) OVER () AS staffed
    FROM corporation_memberships WHERE corporation_id=$1 AND status='ACTIVE'
  ) roster WHERE player_id=$2`,[companyId,playerId]);
  if(!member) return null;
  const actingDirector=member.size===1 && member.role!=='OWNER';
  return {...member,actingDirector,canSpend:actingDirector || ['OWNER','DEPUTY'].includes(member.role) || member.accountant,
    needsAppointment:member.size>1 && !member.staffed};
}
