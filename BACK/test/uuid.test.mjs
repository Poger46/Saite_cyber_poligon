import test from 'node:test';
import assert from 'node:assert/strict';
import { uuid } from '../src/uuid.mjs';

test('UUID accepts complete identifiers without restricting version, normalizes case and spaces', () => {
  assert.equal(uuid(' 550E8400-E29B-41D4-A716-446655440000 '), '550e8400-e29b-41d4-a716-446655440000');
  assert.equal(uuid('00000000-0000-0000-0000-000000000000'), '00000000-0000-0000-0000-000000000000');
});

test('UUID rejects missing, shortened, malformed and non-string input with a safe 400', () => {
  for (const value of [undefined, null, '', 'abc', 'dead-beef', '-', 123, {}, [], ['550e8400-e29b-41d4-a716-446655440000'], '550e8400e29b41d4a716446655440000', '550e8400-e29b-41d4-a716-44665544000z', '550e8400-e29b-41d4-a716-446655440000/extra']) {
    assert.throws(() => uuid(value, 'targetNodeId'), error => error.status === 400 && error.code === 'VALIDATION_ERROR' && error.message.startsWith('targetNodeId:'));
  }
});
