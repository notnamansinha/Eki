import { test } from 'node:test';
import assert from 'node:assert/strict';
import { nodeVersionWarning, SUPPORTED_NODE_MAJOR } from './qa/node-version.mjs';

test('the supported Node major produces no warning', () => {
  assert.equal(nodeVersionWarning(`v${SUPPORTED_NODE_MAJOR}.23.0`), null);
});

test('other majors produce a one-line warning naming both versions', () => {
  const message = nodeVersionWarning('v26.8.2');
  assert.match(message, /^Wrong Node version: running v26\.8\.2, but .* Node 24\.x/);
  assert.equal(message.includes('\n'), false);
  assert.match(nodeVersionWarning('v22.1.0'), /v22\.1\.0/);
});
