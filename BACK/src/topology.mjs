export function nodeVisibleToCorporation(node, corporationId, discovered = false) {
  if (!node || node.status !== "AVAILABLE") return false;
  return node.visibility === "PUBLIC" || node.is_gateway === true || node.corporation_id === corporationId || discovered === true;
}

export function segmentShouldReveal(node, winnerRole) {
  return node?.is_gateway === true && winnerRole === "ATTACKER";
}
