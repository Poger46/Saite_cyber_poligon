export const memoryDataCost=10;

// These receipts include completed purchases, even when the applicant has since left.
export async function memoryApprovals(c,id,scope) {
  const personal=scope==='player';
  if(!personal && scope!=='company') throw new Error('Invalid memory approval scope');
  const {rows}=await c.query(`SELECT r.id, r.decided_at AS "approvedAt", co.name AS "companyName",
    m.player_id AS "applicantId", applicant.display_name AS "applicantName",
    r.decided_by AS "approvedById", approver.display_name AS "approvedByName"
    FROM wave1_memory_requests r JOIN corporation_memberships m ON m.id=r.membership_id
    JOIN corporations co ON co.id=m.corporation_id JOIN players applicant ON applicant.id=m.player_id
    JOIN players approver ON approver.id=r.decided_by
    WHERE r.status='approved' AND ${personal?'m.player_id':'m.corporation_id'}=$1
    ORDER BY r.decided_at DESC,r.id DESC LIMIT ${personal?1:20}`,[id]);
  return rows;
}
