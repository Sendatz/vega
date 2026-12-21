import assert from 'node:assert/strict';

import { writeFile } from 'node:fs/promises';

import { join } from 'node:path';

import { test } from 'node:test';

import type { VerdictRecord } from './types.js';

import { recordAutomationHold, resolveAutomationHold } from './core/automation-hold.js';

import { fixture, spawns } from './runners/verified-candidate.test.fixture.js';

import { issueReviewedCandidate } from './cli-features.js';

import { checkout, hasReceipt, patchFor, reloadRequest, request, reviewedCandidateChecker, signedRecord } from './cli-verify-features.test.fixture.js';

test('reviewed candidate reload rejects a corrupt hold store', async () => {
  const checkReviewedCandidate = await reviewedCandidateChecker();
  const value = await fixture();
  await checkout(value.root, 'reviewed-topic');
  const options = value.options;
  const record = await signedRecord(value.root, options.baseSha, options.headSha);
  const input = request(options, record);
  const hold = await recordAutomationHold(input.holdDir, {
    revision: options.headSha, policyDigest: 'd'.repeat(64), featureId: 'app', reason: 'ci',
  });
  await resolveAutomationHold(input.holdDir, hold.id, 'operator', 'private fixture resolution');
  await writeFile(join(input.holdDir, 'resolutions', `${hold.id}.json`), '{');
  await assert.rejects(checkReviewedCandidate(reloadRequest(input), async (selected) => ({
    ...(await patchFor(options, selected)), protectedPaths: [],
  })));
  assert.equal((await spawns(value.spawnLog)).length, 0);
});

test('rejects invalid source and unauthorized caller before loading a patch', async () => {
  const value = await fixture();
  await checkout(value.root, 'reviewed-topic');
  const options = value.options;
  const record = await signedRecord(value.root, options.baseSha, options.headSha);
  let loads = 0;
  const load = async (selected: VerdictRecord) => { loads += 1; return patchFor(options, selected); };
  await assert.rejects(issueReviewedCandidate({ ...request(options, record), env: { ...request(options, record).env, SVEGA_PR_HEAD_SHA: '0'.repeat(40) } }, load));
  await assert.rejects(issueReviewedCandidate({ ...request(options, record), caller: 'Intruder' }, load));
  assert.equal(loads, 0);
  assert.equal(await hasReceipt(options), false);
});
