import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { checkVerifiedCandidate, issueVerifiedCandidate } from './verified-candidate.js';
import { fixture, git, type Feature } from './verified-candidate.test.fixture.js';

test('O1 declines before spawning when the two diffs select different required features', async () => {
  const { options, root, spawnLog, feature, commit } = await fixture();
  const flag = (state: string): string => `${state}\n${'unchanged detail\n'.repeat(30)}`;
  const baseSha = await commit('main', { 'src/flag.txt': flag('off') });
  git(root, 'branch', 'topic');
  const headSha = await commit('topic', { 'src/flag.txt': flag('on') });
  git(root, 'checkout', '-q', 'main');
  await mkdir(join(root, 'lib'));
  git(root, 'mv', 'src/flag.txt', 'lib/flag.txt');
  const trunkSha = await commit('main', {});
  const both: Feature = { ...feature, coveredFiles: ['src', 'lib'] };
  for (const [id, path] of [['checkout-only', 'lib'], ['reviewed-only', 'src']] as const) {
    const featureMap = [both, { ...feature, id, coveredFiles: [path] }];
    const input = { ...options, baseSha, headSha, trunkSha, featureMap };
    for (const run of [issueVerifiedCandidate, checkVerifiedCandidate]) {
      const result = await run(input);
      assert.deepEqual(result.reasons, ['Required features differ between the reviewed change and the candidate checkout.'], id);
      assert.deepEqual(result.requiredFeatures, ['app', id]);
      assert.equal(existsSync(spawnLog), false, id);
    }
  }
});
