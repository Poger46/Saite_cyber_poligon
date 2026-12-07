// Bounded cache for public/reference data, never for authorization or game rules.
export function createReadCache(ttlMs = 1000, limit = 256, clock = Date.now) {
  const entries = new Map();
  return {
    clear() { entries.clear(); },
    get(key, load) {
      const cached = entries.get(key);
      if (cached && (cached.pending || cached.until > clock())) return cached.promise;
      if (entries.size >= limit) entries.delete(entries.keys().next().value);
      const entry = { pending: true, until: 0 };
      entry.promise = Promise.resolve().then(load).then(value => {
        entry.pending = false; entry.until = clock() + ttlMs; return value;
      }, error => { if (entries.get(key) === entry) entries.delete(key); throw error; });
      entries.set(key, entry); return entry.promise;
    }
  };
}
