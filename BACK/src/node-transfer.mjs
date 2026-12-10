import { hour } from './recovery.mjs';

// The caller holds the company locks and settles stock and money in the same transaction.
export async function transferNode(client, {
  nodeId, sellerId, buyerId, buyerGatewayId, transferredIds, at, purchaseBasis, storedUnits,
}) {
  const node = await client.query(`
    UPDATE nodes SET corporation_id=$2,
      parent_node_id=CASE WHEN parent_node_id=ANY($4::uuid[]) THEN parent_node_id ELSE $5 END
    WHERE corporation_id=$1 AND id=$3`,
    [sellerId, buyerId, nodeId, transferredIds, buyerGatewayId]);
  if (node.rowCount !== 1) throw Error('Transferred node owner changed');

  const due = at + hour;
  await client.query(`
    UPDATE wave1_support SET corporation_id=$2, next_bill=$4, request_id=gen_random_uuid()
    WHERE corporation_id=$1 AND node_id=$3`, [sellerId, buyerId, nodeId, due]);

  const meter = await client.query(`
    UPDATE wave1_meter SET corporation_id=$2, running_since=NULL, due_ms=$4, accrued=0,
      acquired_ms=$5, bought_basis=$6, upgrade_basis=0, units=$7, cycle_ms=NULL, selling=false
    WHERE corporation_id=$1 AND node_id=$3`,
    [sellerId, buyerId, nodeId, due, at, String(purchaseBasis), storedUnits]);
  if (meter.rowCount !== 1) throw Error('Transferred node meter missing');
}
