import test from "node:test";
import assert from "node:assert/strict";
import { infrastructureTemplate, rewardForSystemNode, systemCorporations, validateSystemInfrastructure } from "../src/system-corporations.mjs";

test("catalog defines five system corporations", () => {
  assert.equal(systemCorporations.length, 5);
  assert.equal(new Set(systemCorporations.map((corporation) => corporation.name)).size, 5);
});

test("every system corporation receives a valid 30-node hierarchy", () => {
  assert.equal(validateSystemInfrastructure(), true);
  assert.equal(infrastructureTemplate.length, 30);
  assert.equal(infrastructureTemplate.filter((node) => node.gateway).length, 1);
  assert.deepEqual(new Set(infrastructureTemplate.map((node) => node.difficulty)), new Set([1, 2, 3, 4, 5]));
});

test("all internal nodes descend from the public gateway", () => {
  const byKey = new Map(infrastructureTemplate.map((node) => [node.key, node]));
  for (const node of infrastructureTemplate.filter((item) => !item.gateway)) {
    let cursor = node;
    const visited = new Set();
    while (cursor.parent) {
      assert.equal(visited.has(cursor.key), false, `cycle at ${cursor.key}`);
      visited.add(cursor.key);
      cursor = byKey.get(cursor.parent);
      assert.ok(cursor, `missing parent for ${node.key}`);
    }
    assert.equal(cursor.key, "gateway");
  }
});

test("every server type has a distinct populated reward profile", () => {
  const corporation = systemCorporations[0];
  const rewards = infrastructureTemplate.map((node) => rewardForSystemNode(corporation, node));
  assert.ok(rewards.every((reward) => reward.credits > 0 && reward.experience > 0 && reward.rewardType && reward.description));
  assert.equal(new Set(rewards.map((reward) => reward.rewardType)).size, 8);
  assert.ok(rewards.filter((reward) => reward.rewardType === "COMPONENTS").every((reward) => reward.components.length > 0));
  assert.ok(rewards.filter((reward) => reward.terminalRequired).every((reward) => reward.rewardType === "SPECIAL_PRIZE"));
});
