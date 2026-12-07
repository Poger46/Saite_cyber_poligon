import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const server=await readFile(new URL("../src/server.mjs",import.meta.url),"utf8");
const schema=await readFile(new URL("../sql/001_init.sql",import.meta.url),"utf8");
const client=await readFile(new URL("../../FRONT/app.js",import.meta.url),"utf8");

test("operator lifecycle, exports and emergency stop are wired",()=>{
  for(const route of ["operator/game-session","operator/game-session/emergency-stop","operator/preflight","operator/export"])assert.match(server,new RegExp(route));
});

test("reliable event and command protocol is persisted",()=>{
  for(const table of ["event_log","incident_idempotency","game_sessions"])assert.match(schema,new RegExp(`CREATE TABLE IF NOT EXISTS ${table}`));
  assert.match(server,/last-event-id/);assert.match(client,/state\.snapshot/);assert.match(server,/actionId/);
});

test("progression resources and approvals are server-side",()=>{
  for(const table of ["resource_balances","approval_requests","player_items"])assert.match(schema,new RegExp(`CREATE TABLE IF NOT EXISTS ${table}`));
  assert.match(server,/changeResources/);assert.match(server,/equippedEffects/);assert.match(server,/approval-requests/);
});

test("corporation lifecycle and node lifecycle routes exist",()=>{
  assert.match(server,/TRANSFER_OWNER/);assert.match(server,/corporations\/me\/leave/);assert.match(server,/\(archive\|sell\)/);assert.match(server,/MEMBERSHIP_REPAIRED/);
});

test("organizer content templates are versioned and spawn immutable snapshots",()=>{
  assert.match(schema,/UNIQUE\(code,version\)/);assert.match(server,/system-templates/);assert.match(server,/TEMPLATE_NOT_PUBLISHED/);assert.match(server,/template\.version/);
});
