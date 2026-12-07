import { createHash } from 'node:crypto';
const versions = new WeakMap();
// The database visibility query runs first. A reference only suppresses unchanged
// public/reference fields; it never caches permissions, credits or active games.
export function profileReference(profile, knownVersion = '') {
  let version = versions.get(profile.nodes);
  const scope = profile.corporation?.id || 'public';
  if (!version || version.scope !== scope) {
    version = {scope, value:createHash('sha256').update(JSON.stringify([scope,profile.nodes,profile.itemCatalog])).digest('hex')};
    versions.set(profile.nodes, version);
  }
  const result = {...profile,referenceVersion:version.value,referenceUnchanged:knownVersion===version.value};
  if (result.referenceUnchanged) { delete result.nodes; delete result.itemCatalog; }
  return result;
}
