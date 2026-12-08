import test from 'node:test';
import assert from 'node:assert/strict';
import { deadlineScale } from './qa/deadline-scale.mjs';

test('deadline scale defaults to 1 and ignores invalid values', () => {
  for (const value of [undefined, '', 'abc', '0', '0.5', '-2', 'NaN', 'Infinity']) assert.equal(deadlineScale({ EKI_QA_DEADLINE_SCALE: value }), 1, String(value));
});
test('deadline scale accepts 1 to 4 and clamps larger values', () => {
  assert.equal(deadlineScale({ EKI_QA_DEADLINE_SCALE: '1.5' }), 1.5);
  assert.equal(deadlineScale({ EKI_QA_DEADLINE_SCALE: '4' }), 4);
  assert.equal(deadlineScale({ EKI_QA_DEADLINE_SCALE: '100' }), 4);
});
