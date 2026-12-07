import cluster from 'node:cluster';
import { availableParallelism } from 'node:os';
import { createClusterState } from './cluster-state.mjs';
const count = Number(process.env.WEB_WORKERS || Math.min(4, availableParallelism()));
if (!Number.isInteger(count) || count < 1 || count > 16) throw Error('WEB_WORKERS must be 1..16');
if (cluster.isWorker || count === 1) {
  await import('./server.mjs');
} else {
  const state = createClusterState(); let stopping = false; const crashes = [];
  cluster.schedulingPolicy = cluster.SCHED_RR;
  const send = (worker, message) => { if (worker.isConnected()) worker.send(message, error => { if (error && !stopping) console.error('Worker IPC failed', worker.id, error.message); }); };
  const elect = () => { const workers = Object.values(cluster.workers).filter(w=>w.isConnected()); const first = workers[0]?.id; for (const w of workers) send(w, { hvd:'leader', value:w.id===first }); };
  const spawn = () => {
    const worker = cluster.fork({ HVD_CLUSTER_WORKER:'1', DB_POOL_MAX:process.env.DB_POOL_MAX || '10' });
    worker.on('online', elect);
    worker.on('message', message => {
      if (message?.hvd === 'ready') { elect(); return; }
      if (message?.hvd === 'request') {
        try { send(worker, { hvd:'reply', id:message.id, value:state.handle(message.op, message.data, worker.id) }); }
        catch { send(worker, { hvd:'reply', id:message.id, error:true }); }
      } else if (message?.hvd === 'event' && ['packets','invalidate'].includes(message.op)) {
        for (const peer of Object.values(cluster.workers)) send(peer, message);
      }
    });
  };
  const stop = signal => { if (stopping) return; stopping=true; for (const w of Object.values(cluster.workers)) w.process.kill(signal); setTimeout(()=>process.exit(1),12000).unref(); };
  process.on('SIGTERM',()=>stop('SIGTERM')); process.on('SIGINT',()=>stop('SIGINT'));
  cluster.on('exit',(worker,code,signal)=>{
    state.removeWorker(worker.id);
    if (stopping) { if (!Object.keys(cluster.workers).length) process.exit(process.exitCode || 0); return; }
    console.error(`Worker ${worker.process.pid} exited (${code}/${signal}); replacing`);
    const now=Date.now(); crashes.push(now); while(crashes[0]<now-60000)crashes.shift();
    if(crashes.length>10){stop('SIGTERM');process.exitCode=1;return;}
    spawn(); elect();
  });
  setInterval(()=>state.prune(),30000).unref();
  for(let i=0;i<count;i++)spawn();
  console.log(`Cluster primary ${process.pid}: ${count} HTTP workers`);
}
