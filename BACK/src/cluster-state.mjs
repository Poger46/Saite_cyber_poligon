import { createLoginGuard } from './auth-security.mjs';
// Primary-process state: atomic across workers, ephemeral across full restarts.
export function createClusterState(clock = Date.now) {
  const tickets = new Map(), buckets = new Map(), connections = new Map();
  const loginGuard = createLoginGuard(clock);
  let sequence = 0;
  return {
    removeWorker(id) { connections.delete(id); },
    handle(op, data = {}, worker = 0) {
      const now = clock();
      if (op === 'login-begin') return loginGuard.begin(data);
      if (op === 'login-finish') { loginGuard.finish(data); return true; }
      if (op === 'sequence') { const first = sequence + 1; sequence += data.count; return first; }
      if (op === 'ticket-put') { tickets.set(data.key, { playerId: data.playerId, expiresAt: now + 30000 }); return true; }
      if (op === 'ticket-take') { const item = tickets.get(data.key); tickets.delete(data.key); return item && item.expiresAt > now ? item : null; }
      if (op === 'limit') {
        const entry = buckets.get(data.key), times = (entry?.times || []).filter(t => now - t < data.windowMs);
        if (times.length >= data.maximum) return false;
        times.push(now); buckets.set(data.key, { times, windowMs: data.windowMs }); return true;
      }
      if (op === 'connection') {
        const entries = connections.get(worker) || new Map();
        const count = Math.max(0, (entries.get(data.playerId) || 0) + data.delta);
        if (count) entries.set(data.playerId, count); else entries.delete(data.playerId);
        connections.set(worker, entries); return true;
      }
      if (op === 'connections') return [...connections.values()].reduce((sum, entries) => sum + (data.playerId ? entries.get(data.playerId) || 0 : [...entries.values()].reduce((a,b)=>a+b,0)), 0);
      throw new Error(`Unknown coordinator operation: ${op}`);
    },
    prune() {
      loginGuard.prune();
      const now = clock();
      for (const [key, item] of tickets) if (item.expiresAt <= now) tickets.delete(key);
      for (const [key, item] of buckets) if (item.times.at(-1) + item.windowMs <= now) buckets.delete(key);
    }
  };
}
