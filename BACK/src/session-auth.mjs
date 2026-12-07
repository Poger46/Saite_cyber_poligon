import { createEventWriter } from './load-resilience.mjs';

// Authorization is always read fresh, including revocation, expiry and player status.
// A recently touched session takes a SELECT-only path; no authorization is cached.
export const sessionAuthSql = `SELECT p.*, s.id session_id,
  (s.last_seen_at<now()-interval '15 seconds') presence_due
  FROM player_sessions s JOIN players p ON p.id=s.player_id
  WHERE s.token_hash=$1 AND s.revoked_at IS NULL AND s.expires_at>now() AND p.status='ACTIVE'`;

export const sessionTouchSql = `UPDATE player_sessions SET last_seen_at=now()
  WHERE id=ANY($1::uuid[]) AND revoked_at IS NULL AND expires_at>now()
    AND last_seen_at<now()-interval '15 seconds'`;

export function createSessionAuthenticator(client) {
  const pending = new Map();
  const writer = createEventWriter(ids => client.query(sessionTouchSql, [[...new Set(ids)]]));
  return {
    async authenticate(tokenHash) {
      const { rows } = await client.query(sessionAuthSql, [tokenHash]);
      const row = rows[0];
      if (!row) return null;
      const { presence_due, ...player } = row;
      if (presence_due) {
        let touch = pending.get(player.session_id);
        if (!touch) {
          touch = writer.write([player.session_id]).finally(() => pending.delete(player.session_id));
          pending.set(player.session_id, touch);
        }
        // Keep presence durable before completing the request, including failures.
        await touch;
      }
      return player;
    },
    close: () => writer.close()
  };
}
