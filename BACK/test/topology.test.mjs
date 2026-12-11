import test from "node:test";
import assert from "node:assert/strict";
import { nodeVisibleToCorporation, segmentShouldReveal } from "../src/topology.mjs";
import { readFileSync } from "node:fs";

const serverSource = readFileSync(new URL("../src/server.mjs", import.meta.url), "utf8");

const node = (changes = {}) => ({ status: "AVAILABLE", visibility: "PUBLIC", corporation_id: "corp-b", is_gateway: false, ...changes });

test("legacy mode keeps public nodes and gateways visible before discovery", () => {
  assert.equal(nodeVisibleToCorporation(node(), "corp-a"), true);
  assert.equal(nodeVisibleToCorporation(node({ visibility: "BEHIND_GATEWAY", is_gateway: true }), "corp-a"), true);
});

test("hidden nodes require ownership or corporation discovery", () => {
  const hidden = node({ visibility: "BEHIND_GATEWAY" });
  assert.equal(nodeVisibleToCorporation(hidden, "corp-a", false), false);
  assert.equal(nodeVisibleToCorporation(hidden, "corp-a", true), true);
  assert.equal(nodeVisibleToCorporation(hidden, "corp-b", false), true);
});

test("only an attacker victory against a gateway reveals its segment", () => {
  assert.equal(segmentShouldReveal(node({ is_gateway: true }), "ATTACKER"), true);
  assert.equal(segmentShouldReveal(node({ is_gateway: true }), "DEFENDER"), false);
  assert.equal(segmentShouldReveal(node(), "ATTACKER"), false);
});

test("gateway discovery recursively reveals the logical infrastructure tree", () => {
  assert.match(serverSource, /WITH RECURSIVE segment/);
  assert.match(serverSource, /JOIN segment parent ON child\.parent_node_id=parent\.id/);
});
