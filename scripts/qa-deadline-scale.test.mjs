import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { deadlineScale, scaledTimeout } from './qa/deadline-scale.mjs';

test('deadline scale defaults to 1 and ignores invalid values', () => {
  for (const value of [undefined, '', 'abc', '0', '0.5', '-2', 'NaN', 'Infinity']) assert.equal(deadlineScale({ EKI_QA_DEADLINE_SCALE: value }), 1, String(value));
});
test('deadline scale accepts 1 to 4 and clamps larger values', () => {
  assert.equal(deadlineScale({ EKI_QA_DEADLINE_SCALE: '1.5' }), 1.5);
  assert.equal(deadlineScale({ EKI_QA_DEADLINE_SCALE: '4' }), 4);
  assert.equal(deadlineScale({ EKI_QA_DEADLINE_SCALE: '100' }), 4);
});
test('scaled timeouts are whole milliseconds for decimal scales', () => {
  // The runner budgets: Playwright child, Vitest child, launcher and campaign.
  for (const ms of [6 * 60_000, 240_000, 8 * 60_000, 480_000, 390_000]) {
    for (const scale of ['1.1', '1.07', '2.3']) {
      const timeout = scaledTimeout(ms, { EKI_QA_DEADLINE_SCALE: scale });
      assert.ok(Number.isInteger(timeout), `${ms} x ${scale} = ${timeout}`);
      assert.ok(Math.abs(timeout - ms * Number(scale)) <= 0.5, `${ms} x ${scale} = ${timeout}`);
    }
  }
  assert.equal(scaledTimeout(6 * 60_000, { EKI_QA_DEADLINE_SCALE: '1.1' }), 396_000);
  assert.equal(scaledTimeout(240_000, { EKI_QA_DEADLINE_SCALE: '1.07' }), 256_800);
  assert.equal(scaledTimeout(6 * 60_000, { EKI_QA_DEADLINE_SCALE: '2.3' }), 828_000);
  assert.equal(scaledTimeout(240_000, {}), 240_000);
});
test('spawnSync accepts a decimal-scaled timeout', () => {
  // 6 * 60_000 * 1.1 is 396000.00000000006, which spawnSync rejects with ERR_OUT_OF_RANGE.
  for (const scale of ['1.1', '1.07', '2.3']) {
    const result = spawnSync(process.execPath, ['-e', '0'], { timeout: scaledTimeout(6 * 60_000, { EKI_QA_DEADLINE_SCALE: scale }) });
    assert.equal(result.error, undefined, scale);
    assert.equal(result.status, 0, scale);
  }
});
