// Independent, coalesced readiness probe. Never reports success without a DB reply.
export function createReadinessProbe(client) {
  let pending;
  return () => {
    if (!pending) pending = Promise.resolve().then(() => client.query('SELECT 1'))
      .then(() => true, () => false).finally(() => { pending = undefined; });
    return pending;
  };
}

// Three selective index scans instead of scanning every unfinished incident.
export const admissionCountsSql = `SELECT
  (SELECT count(*)::int FROM incidents WHERE finished_at IS NULL AND attacker_id=$1) player_outgoing,
  (SELECT count(*)::int FROM incidents WHERE finished_at IS NULL AND target_node_id=$2) node_incoming,
  (SELECT count(*)::int FROM incidents WHERE finished_at IS NULL AND defender_corporation_id=$3) corporation_incoming`;

// One durable INSERT for concurrent broadcasts; callers publish only after it commits.
export function createEventWriter(persist, { delayMs = 20, maxRecords = 512, maxQueuedRecords = 8192 } = {}) {
  let queue = [], size = 0, timer, running = null, closing = false;
  const flush = () => {
    clearTimeout(timer); timer = undefined;
    if (running) return running;
    if (!queue.length) return Promise.resolve();
    const batch = []; let count = 0;
    while (queue.length && (!batch.length || count + queue[0].records.length <= maxRecords)) {
      const item = queue.shift(); batch.push(item); count += item.records.length;
    }
    size -= count;
    running = Promise.resolve().then(() => persist(batch.flatMap(item => item.records)))
      .then(() => { for (const item of batch) item.resolve(); }, error => { for (const item of batch) item.reject(error); })
      .finally(() => {
        running = null;
        if (queue.length) {
          if (closing || size >= maxRecords) void flush();
          else if (!timer) timer = setTimeout(flush, delayMs);
        }
      });
    return running;
  };
  return {
    write(records) {
      if (closing) return Promise.reject(Error('Event writer is closing'));
      if (!records.length) return Promise.resolve();
      if (size + records.length > maxQueuedRecords) return Promise.reject(Error('Event persistence queue full'));
      const done = new Promise((resolve, reject) => { queue.push({ records, resolve, reject }); size += records.length; });
      if (size >= maxRecords) void flush();
      else if (!timer && !running) timer = setTimeout(flush, delayMs);
      return done;
    },
    async close() {
      closing = true;
      while (running || queue.length) await flush();
      clearTimeout(timer);
    }
  };
}
