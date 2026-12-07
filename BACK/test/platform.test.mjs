import test from "node:test";
import assert from "node:assert/strict";
import { antiFarmMultiplier, calculateReward, difficultyRating, difficultyTier, findCatalogItem, normalizeUpgrades, parseCli, safeVfsPath, scheduleAvailable, validateSystemTemplate } from "../src/platform.mjs";

test("CLI parser accepts only the documented command whitelist", () => {
  assert.deepEqual(parseCli("nodes --own"), { command: "nodes", args: ["--own"] });
  assert.throws(() => parseCli("cat x; whoami"), /Недопустимые/);
  assert.throws(() => parseCli("powershell"), /Неизвестная/);
});

test("difficulty derives a stable 1-100 rating and tier", () => {
  const rating = difficultyRating({ difficulty: 2, upgrades: { firewall: 2, encryption: 1 } });
  assert.equal(rating, 40);
  assert.equal(difficultyTier(rating), 2);
});

test("server branches retain levels above five independently of combat difficulty", () => {
  for (const level of [5, 6, 100, 1000]) {
    const upgrades = normalizeUpgrades({ firewall: level, compute: String(level + 1) });
    assert.equal(upgrades.firewall, level);
    assert.equal(upgrades.compute, level + 1);
    assert.equal(upgrades.encryption, 0);
    assert.equal(normalizeUpgrades(upgrades).compute, level + 1);
  }
  assert.equal(difficultyTier(difficultyRating({ upgrades: { firewall: 1000 } })), 5);
});

test("reward engine exposes coefficients and anti-farm", () => {
  assert.equal(antiFarmMultiplier(0), 1);
  assert.equal(antiFarmMultiplier(1), 0.5);
  assert.equal(antiFarmMultiplier(2), 0);
  const reward = calculateReward({ baseCredits: 1000, baseExperience: 100, difficulty: 4, performance: 1.1, threat: 1.2, antiFarm: 0.5 });
  assert.equal(reward.credits, 990);
  assert.equal(reward.breakdown.antiFarmMultiplier, 0.5);
});

test("system template validation rejects unsafe or unsustainable content", () => {
  assert.equal(validateSystemTemplate({ minigames: ["MEMORY_PATCH"], globalStock: 2, cooldownSeconds: 60 }).valid, true);
  assert.equal(validateSystemTemplate({ minigames: [], externalUrl: "https://example.test" }).valid, false);
  assert.equal(validateSystemTemplate({ minigames: ["RUN_ARBITRARY_CODE"] }).valid, false);
});

test("catalog and VFS helpers are deterministic", () => {
  assert.equal(findCatalogItem("scripts", "ICE_WALL").role, "DEFENDER");
  assert.equal(safeVfsPath("/logs", "../README.txt"), "/README.txt");
});

test("system target schedules are enforced in UTC",()=>{
  const now=new Date("2026-09-11T12:00:00Z");
  assert.equal(scheduleAvailable({startsAt:"2026-09-11T11:00:00Z",endsAt:"2026-09-11T13:00:00Z",utcWeekdays:[5]},now),true);
  assert.equal(scheduleAvailable({startsAt:"2026-09-12T00:00:00Z"},now),false);
});
