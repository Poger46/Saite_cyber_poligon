import test from 'node:test';
import assert from 'node:assert/strict';
import { salePrice } from '../src/node-sale.mjs';

test('voluntary sale rounds the percentage down and preserves integer precision above the wallet display range',()=>{
  assert.equal(salePrice('0'),'0');
  assert.equal(salePrice('1001'),'600');
  assert.equal(salePrice('9007199254740993'),'5404319552844595');
});
