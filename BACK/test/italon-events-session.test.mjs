import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import vm from "node:vm";

const source = readFileSync(new URL("../../FRONT/app.js", import.meta.url), "utf8");
const start = source.search(/(?:let eventReconnectTimer;|function logout\(\))/);
const eventsCode = source.slice(start, source.indexOf("const inviteFromLink", start));

test("event tickets stay scoped to the current session and transient errors recover", async () => {
  const elements = new Map();
  const element = id => {
    if (!elements.has(id)) elements.set(id, { close() {}, replaceChildren() {} });
    return elements.get(id);
  };
  const storage = new Map([["hvdToken", "expired"]]);
  const timers = new Map();
  const streams = [];
  let sequence = 0;
  let refreshes = 0;
  let requests = 0;
  let ticket = async () => { throw Object.assign(new Error("Expired"), { status: 401 }); };
  const context = vm.createContext({
    $: element, document: { querySelector: element },
    localStorage: { getItem: key => storage.get(key), removeItem: key => storage.delete(key), setItem: (key, value) => storage.set(key, value) },
    setTimeout: (callback, delay) => { timers.set(++sequence, { callback, delay }); return sequence; },
    clearTimeout: id => timers.delete(id),
    api: path => { assert.equal(path, "/events-ticket"); requests++; return ticket(); },
    EventSource: class {
      listeners = new Map();
      constructor() { streams.push(this); }
      addEventListener(name, callback) { this.listeners.set(name, callback); }
      close() { this.closed = true; }
    },
    refresh: async () => { refreshes++; }
  });
  const run = script => vm.runInContext(script, context);
  run('let token = "expired", state, events, eventRevision = 0, mapSignature, mapSelected, mapQuery, mapKind; const dirtyControls = new Set();');
  run(eventsCode);
  await run("connectEvents()");
  assert.equal(requests, 1);
  assert.equal(timers.size, 0);
  assert.equal(storage.has("hvdToken"), false);
  assert.equal(element("#login").hidden, false);

  ticket = async () => ({ ticket: "valid" });
  await run('acceptAuth({ accessToken: "first" })');
  await setImmediate();
  assert.equal(streams.length, 1);
  streams[0].listeners.get("state.snapshot")({});
  assert.equal(refreshes, 2);
  streams[0].onopen();
  streams[0].onerror();
  assert.deepEqual([...timers.values()].map(item => item.delay), [1500]);

  let rejectOld;
  ticket = () => new Promise((resolve, reject) => { rejectOld = reject; });
  const old = run("connectEvents()");
  assert.equal(timers.size, 0);
  ticket = async () => ({ ticket: "new" });
  await run('acceptAuth({ accessToken: "second" })');
  await setImmediate();
  rejectOld(Object.assign(new Error("Expired"), { status: 401 }));
  await old;
  assert.equal(storage.get("hvdToken"), "second");
  assert.equal(streams.length, 2);
  assert.equal(streams[1].closed, undefined);
  assert.equal(timers.size, 0);

  ticket = async () => { throw new Error("Offline"); };
  await run("connectEvents()");
  assert.deepEqual([...timers.values()].map(item => item.delay), [3000]);
  storage.set("hvdToken", "other-tab");
  run("logout(false)");
  assert.equal(timers.size, 0);
  assert.equal(storage.get("hvdToken"), "other-tab");
});
