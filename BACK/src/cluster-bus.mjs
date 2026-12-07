import { EventEmitter } from 'node:events';
import { createClusterState } from './cluster-state.mjs';
const clustered = process.env.HVD_CLUSTER_WORKER === '1';
const local = createClusterState(), events = new EventEmitter(), pending = new Map();
let requestId = 0;
export let sweepLeader = !clustered;
function unavailable() { return Object.assign(new Error('Cluster coordinator unavailable'), { status: 503, code: 'COORDINATOR_UNAVAILABLE' }); }
if (clustered) {
  process.on('message', message => {
    if (message?.hvd === 'reply') {
      const item = pending.get(message.id); if (!item) return;
      pending.delete(message.id); clearTimeout(item.timer);
      if (message.error) item.reject(unavailable()); else item.resolve(message.value);
    } else if (message?.hvd === 'event') events.emit(message.op, message.data);
    else if (message?.hvd === 'leader') sweepLeader = message.value;
  });
  process.on('disconnect', () => process.exit(1));
  process.send({ hvd: 'ready' });
} else setInterval(() => local.prune(), 30000).unref();
export function request(op, data = {}) {
  if (!clustered) return Promise.resolve(local.handle(op, data));
  return new Promise((resolve, reject) => {
    const id = ++requestId;
    const timer = setTimeout(() => { pending.delete(id); reject(unavailable()); }, 5000);
    pending.set(id, { resolve, reject, timer });
    process.send({ hvd: 'request', id, op, data }, error => {
      if (error && pending.has(id)) { pending.delete(id); clearTimeout(timer); reject(unavailable()); }
    });
  });
}
export function publish(op, data) {
  if (!clustered) { events.emit(op, data); return; }
  process.send({ hvd: 'event', op, data }, error => { if (error) console.error('Cluster publish failed', error.message); });
}
export function subscribe(op, callback) { events.on(op, callback); }
