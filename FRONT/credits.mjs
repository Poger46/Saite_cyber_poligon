// Keep the existing JSON number shape while it is exact. Larger balances travel
// as decimal strings because JSON does not have an arbitrary-precision integer.
export function walletValue(value) {
  const amount = BigInt(value);
  return amount <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(amount) : amount.toString();
}

export function formatCredits(value) {
  return BigInt(value).toLocaleString("ru-RU");
}
