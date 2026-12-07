import test from 'node:test';
import assert from 'node:assert/strict';
import { hackPayout } from '../../FRONT/hack-payout.mjs';
import { antiFarmMultiplier } from '../src/platform.mjs';
import { walletValue, formatCredits } from '../../FRONT/credits.mjs';

test('balances cross one billion and retain every credit above the JSON safe range', () => {
  assert.equal(walletValue('1000000001'), 1000000001);
  const balance = '922337203685477580812345';
  assert.equal(JSON.parse(JSON.stringify(walletValue(balance))), balance);
  assert.equal(formatCredits(balance).replace(/\s/g, ''), balance);
});

test('new attack rewards grow with target level in both spendable wallets', () => {
  const personal = [50, 100, 150, 200, 250];
  const treasury = [250, 500, 750, 1000, 1250];
  for (let level = 1; level <= 5; level++) {
    assert.deepEqual(hackPayout(level), {credits: treasury[level-1], personalCredits: personal[level-1]});
  }
});

test('same target repeat wins reduce both payouts', () => {
  assert.deepEqual(hackPayout(3, antiFarmMultiplier(1)), {credits:375, personalCredits:75});
  assert.deepEqual(hackPayout(3, antiFarmMultiplier(2)), {credits:0, personalCredits:0});
  assert.throws(() => hackPayout(6), RangeError);
});
