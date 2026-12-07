import {hour, invoice, nextInvoice, stopMeters} from './recovery.mjs';

// The auction price is already reserved. Settlement of a winning bid leaves free cash unchanged.
export function forecastBidDebts(row, meters, now, free, liabilities) {
  const schedule = meters.map(meter => ({...meter}));
  const checkpoints = new Set([now + hour]);
  const byTime = new Map();
  // Input comes from a single ORDER BY due,id, including the proposed bid.
  for (const lot of liabilities) {
    const due = Number(lot.due);
    checkpoints.add(due);
    if (!byTime.has(due)) byTime.set(due, []);
    byTime.get(due).push(lot);
  }

  let available = free;
  let caseDebt = BigInt(row.debt);
  const forecast = [];
  for (const checkpoint of [...checkpoints].sort((a,b) => a-b)) {
    let at;
    do {
      const nextBill = row.auction_state === 'open' ? Infinity : nextInvoice(schedule);
      at = Math.min(nextBill, checkpoint);
      const debts = [], missedBills = [];
      const before = caseDebt;
      for (const lot of byTime.get(at) ?? []) {
        const amount = BigInt(lot.assumed_debt);
        const paid = available >= amount;
        if (paid) available -= amount;
        else {
          caseDebt += amount;
          stopMeters(schedule, at);
        }
        debts.push({id:lot.id, seller:lot.seller, source:lot.source, amount:String(amount),
          status:paid ? 'paid' : 'overdue', availableAfter:String(available)});
      }
      if (row.auction_state !== 'open') {
        for (const meter of schedule.filter(m => m.due === at && (m.since !== null || m.accrued >= hour))) {
          const fee = BigInt(invoice(meter, at));
          if (available >= fee) available -= fee;
          else {
            caseDebt += fee;
            missedBills.push({node:meter.id, kind:meter.kind, amount:String(fee)});
          }
        }
        if (missedBills.length) stopMeters(schedule, at);
      }
      if (at === checkpoint || missedBills.length) forecast.push({
        at, lots:debts.map(d => d.id), debts, missedBills,
        available:String(available), balance:String(available-caseDebt), caseDebt:String(caseDebt),
        opensCase:!row.auction_case && before === 0n && caseDebt > 0n
      });
    } while (at < checkpoint);
  }
  return forecast;
}
