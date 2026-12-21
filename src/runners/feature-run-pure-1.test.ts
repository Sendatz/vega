import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { runFeature } from './feature-run.js';
import { fixture, setupFeatureRunEnv } from './feature-run.test.fixture.js';

setupFeatureRunEnv();

test('a dirty baseline blocks before launch', async (t) => {
  const input = await fixture(t);
  await writeFile(join(input.repoRoot, 'value'), 'draft');
  const result = await runFeature(input);
  assert.equal(result.status, 'blocked');
  assert.match(result.reasons[0] ?? '', /clean target worktree/);
  assert.deepEqual(result.steps, {});
  assert.deepEqual(result.artifacts, []);
  assert.equal('expected' in result, false);
  assert.equal('reproduced' in result, false);
  await assert.rejects(readFile(input.calls), { code: 'ENOENT' });
});

test('checkout failure returns the expected value and no execution evidence', async (t) => {
  const input = await fixture(t);
  const result = await runFeature({ ...input, baseSha: '0'.repeat(input.baseSha.length) });
  assert.equal(result.status, 'fail');
  assert.match(result.reasons[0] ?? '', /Could not create the tested tree/);
  assert.equal(result.expected, false);
  assert.deepEqual(result.steps, {});
  assert.deepEqual(result.artifacts, []);
  assert.equal('observed' in result, false);
  assert.equal('reproduced' in result, false);
  await assert.rejects(readFile(input.calls), { code: 'ENOENT' });
});
