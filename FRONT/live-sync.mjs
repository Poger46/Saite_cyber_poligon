// getRandomValues also works on an HTTP LAN origin; randomUUID requires HTTPS.
export function clientUUID(cryptoApi = globalThis.crypto) {
  if (typeof cryptoApi.randomUUID === 'function') return cryptoApi.randomUUID();
  const bytes = cryptoApi.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 15) | 64; bytes[8] = (bytes[8] & 63) | 128;
  const hex = Array.from(bytes, value => value.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0,8)}-${hex.slice(8,12)}-${hex.slice(12,16)}-${hex.slice(16,20)}-${hex.slice(20)}`;
}

// One refresh in flight; requests received during it form one trailing refresh.
export function createRefreshQueue(run, delayMs = 150) {
  let running = false, timer = null, waiters = [];
  async function flush() {
    timer = null;
    if (running || !waiters.length) return;
    running = true;
    const batch = waiters; waiters = [];
    try { const result = await run(); for (const item of batch) item.resolve(result); }
    catch (error) { for (const item of batch) item.reject(error); }
    finally { running = false; if (waiters.length && !timer) timer = setTimeout(flush, delayMs); }
  }
  return function request(immediate = false) {
    const result = new Promise((resolve, reject) => waiters.push({ resolve, reject }));
    if (!running) {
      if (immediate) { clearTimeout(timer); timer = null; void flush(); }
      else if (!timer) timer = setTimeout(flush, delayMs);
    }
    return result;
  };
}

export function mergeProfile(previous, incoming) {
  if (!incoming.referenceUnchanged) return incoming;
  if (!previous?.referenceVersion || previous.referenceVersion !== incoming.referenceVersion || !Array.isArray(previous.nodes)) throw Error('Profile reference mismatch');
  return {...incoming,nodes:previous.nodes,itemCatalog:previous.itemCatalog};
}

// Rewards, discoveries and assignments still require an authoritative refresh.
export function patchIncident(profile, payload) {
  const incident = payload?.incident || payload;
  if (!profile || !incident?.id || payload?.reward || payload?.assignment || payload?.itemCode || incident.minigame_type==='CORPORATE_OPERATION') return false;
  if (incident.finished_at && !['ABORTED','SYSTEM'].includes(incident.winner_role)) return false;
  const index = profile.incidents.findIndex(item => item.id === incident.id);
  if (index < 0) {
    const node = profile.nodes?.find(item=>item.id===incident.target_node_id);
    if (!node || incident.finished_at || incident.minigame_type==='CORPORATE_OPERATION') return false;
    const name = id => id===profile.player?.id ? profile.player.displayName : profile.corporation?.members?.find(p=>p.id===id)?.display_name;
    if (!name(incident.attacker_id)) return false;
    profile.incidents.unshift({target_name:node.name,target_owner_type:node.owner_type,attacker_name:name(incident.attacker_id),defender_name:name(incident.defender_id),...incident});
    // Never drop an active operation just to trim display history.
    profile.incidents=profile.incidents.filter((item,i)=>!item.finished_at||i<100);
    return true;
  }
  if (profile.incidents[index].finished_at && !incident.finished_at) return true;
  profile.incidents[index] = { ...profile.incidents[index], ...incident };
  return true;
}
