import { test } from 'node:test';
import assert from 'node:assert/strict';
import { campaignCommands, campaignSeeds } from './qa/campaign.mjs';
import { validateCampaign } from './qa/campaign-report.mjs';
import { REVIEWED_UNIT_WORKSPACE_MS } from './qa/deadline-scale.mjs';

test('campaign timeouts for the emulator launcher follow EKI_QA_DEADLINE_SCALE in whole milliseconds', () => {
  const seeds = [42, 0, 7];
  const timeout = (suite, env) => campaignCommands(suite, seeds, env)[0].timeout;
  assert.equal(timeout('browser', {}), 480_000);
  assert.equal(timeout('emulator', {}), 390_000);
  assert.equal(timeout('api', {}), 390_000);
  assert.equal(timeout('browser', { EKI_QA_DEADLINE_SCALE: '2' }), 960_000);
  assert.equal(timeout('emulator', { EKI_QA_DEADLINE_SCALE: '2' }), 780_000);
  assert.equal(timeout('api', { EKI_QA_DEADLINE_SCALE: '1.1' }), 429_000);
  assert.equal(timeout('browser', { EKI_QA_DEADLINE_SCALE: '2.3' }), 1_104_000);
  assert.equal(timeout('browser', { EKI_QA_DEADLINE_SCALE: '100' }), 4 * 480_000);
  // The launcher's own deadline (8 or 6 minutes, scaled) never outlives the campaign's timeout.
  for (const scale of ['1', '1.07', '2', '3.3', '4']) {
    const env = { EKI_QA_DEADLINE_SCALE: scale };
    assert.ok(Number.isInteger(timeout('browser', env)) && timeout('browser', env) >= Math.round(8 * 60_000 * Number(scale)), scale);
    assert.ok(Number.isInteger(timeout('emulator', env)) && timeout('emulator', env) >= Math.round(6 * 60_000 * Number(scale)), scale);
  }
  // Suites that do not run the launcher keep fixed budgets.
  assert.deepEqual(campaignCommands('gnss', seeds, { EKI_QA_DEADLINE_SCALE: '2' }).map(item => item.timeout), [150_000, 150_000, 150_000]);
  assert.equal(timeout('reviewedUnit', { EKI_QA_DEADLINE_SCALE: '2' }), 540_000);
  // A slow GitHub runner needed more than 120 s for the frontend files alone, so
  // both workspaces must fit with room to spare and never outlive the campaign.
  assert.ok(REVIEWED_UNIT_WORKSPACE_MS >= 240_000);
  assert.ok(timeout('reviewedUnit', {}) > 2 * REVIEWED_UNIT_WORKSPACE_MS);
  assert.equal(timeout('native', { EKI_QA_DEADLINE_SCALE: '2' }), 360_000);
  assert.throws(() => campaignCommands('dast', seeds, {}));
});

test('recorded campaign seeds retain regressions and rotate deterministically with validated provenance', () => {
  const sha = '12345678' + 'a'.repeat(32);
  const seeds = campaignSeeds(sha, '2026-10-12');
  assert.deepEqual(seeds.slice(0, 2), [42, 0]);
  assert.deepEqual(campaignSeeds(sha, '2026-10-12'), seeds);
  assert.notEqual(campaignSeeds(sha, '2026-10-13')[2], seeds[2]);
  assert(seeds.every(seed => Number.isInteger(seed) && seed >= 0 && seed <= 0xffffffff));
  for (const [commit, day] of [['testing', '2026-10-12'], [sha, '2026-02-31'], [sha, '../day']])
    assert.throws(() => campaignSeeds(commit, day));
});

test('nightly evidence rejects omitted seeds, another workflow and invented per-seed observations', () => {
  const sha = 'a'.repeat(40), day = '2026-10-12';
  const mapping = { caseId: 'GNSS01', scope: 'input', tests: [{ path: 'input.test.ts', name: 'accepts', level: 'L1' }] };
  const catalog = { sourceCommit: sha, dirty: false, cases: [mapping] };
  const family = { name: 'gnss', level: 'L1', verdict: 'GREEN_FOR_UNIT_SCOPE', mappings: [mapping] };
  const seeds = campaignSeeds(sha, day);
  const campaign = { sourceCommit: sha, dirty: false, suite: 'gnss', day, seeds, accepted: true,
    workflowRunId: '123', physicalMotionExecuted: false, realProvidersExecuted: false,
    observations: seeds.map(seed => ({ seed, accepted: true, exitCode: 0, report: {
      sourceCommit: sha, dirty: false, workflowRunId: '123', seed: String(seed), level: 'L1',
      physicalMotionExecuted: false, realProvidersExecuted: false, verdict: 'GREEN_FOR_UNIT_SCOPE', runnerExitCode: 0,
      startedAt: '2026-10-12T00:00:00Z', finishedAt: '2026-10-12T00:00:01Z',
      counts: { discovered: 1, passed: 1, failed: 0, blocked: 0 }, assertions: [{ path: 'input.test.ts', name: 'accepts', status: 'PASS' }],
      cases: [{ caseId: 'GNSS01', scope: 'input', level: 'L1', status: 'PARTIAL' }],
    } })) };
  assert.deepEqual(validateCampaign(catalog, campaign, family, '123'), []);
  assert(validateCampaign(catalog, campaign, family, '456').length);
  for (const mutate of [item => item.observations.pop(), item => { item.observations[1].seed = 42; },
    item => { item.observations[2].report.assertions[0].name = 'invented'; }]) {
    const invalid = structuredClone(campaign); mutate(invalid);
    assert(validateCampaign(catalog, invalid, family, '123').length);
  }
});
