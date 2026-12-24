import assert from 'node:assert/strict';

import { rm, writeFile } from 'node:fs/promises';

import { join } from 'node:path';

import { test } from 'node:test';

import type { VerdictRecord } from './types.js';

import { fixture, spawns, untrusted, type Feature } from './runners/verified-candidate.test.fixture.js';

import { issueReviewedCandidate } from './cli-features.js';

import { recordAutomationHold, resolveAutomationHold } from './core/automation-hold.js';

import { bugItem, checkout, hasReceipt, patchFor, reloadRequest, request, reviewedCandidateChecker, signedRecord, workItem } from './cli-verify-features.test.fixture.js';

test('reviewed candidate reload throws on dirty or ambiguous reviews before loading and propagates loader failures', async () => {
  const checkReviewedCandidate = await reviewedCandidateChecker();
  const value = await fixture();
  await checkout(value.root, 'reviewed-topic');
  const options = value.options;
  const record = await signedRecord(value.root, options.baseSha, options.headSha);
  const input = request(options, record);
  let loads = 0;
  const load = async (selected: VerdictRecord) => {
    loads += 1;
    return { ...(await patchFor(options, selected)), protectedPaths: [] };
  };
  await writeFile(join(value.root, 'dirty.txt'), 'dirty');
  await assert.rejects(checkReviewedCandidate(reloadRequest(input, join(value.parent, 'holds')), load), /clean checkout/);
  await rm(join(value.root, 'dirty.txt'));
  const ambiguous = { ...record, verifierId: 'Different Reviewer' };
  await assert.rejects(checkReviewedCandidate(reloadRequest({ ...input, records: [record, ambiguous] }, join(value.parent, 'holds')), load), /No unambiguous current review candidate/);
  assert.equal(loads, 0);
  let dirtyLoads = 0;
  await assert.rejects(checkReviewedCandidate(reloadRequest(input, join(value.parent, 'holds')), async (selected) => {
    dirtyLoads += 1;
    await writeFile(join(value.root, 'dirty.txt'), 'loader dirtied checkout');
    return { ...(await patchFor(options, selected)), protectedPaths: [] };
  }), /remain a clean checkout/);
  assert.equal(dirtyLoads, 1);
  await rm(join(value.root, 'dirty.txt'));
  await assert.rejects(checkReviewedCandidate(reloadRequest(input, join(value.parent, 'holds')), async () => {
    throw new Error('loader failed');
  }), /loader failed/);
  assert.equal(loads, 0);
});

test('rejects an invalid signature, untrusted driver, and same-PR bug without before evidence', async () => {
  const value = await fixture();
  await checkout(value.root, 'reviewed-topic');
  const options = value.options;
  const record = await signedRecord(value.root, options.baseSha, options.headSha);
  const badSignature = { ...record, signature: '0'.repeat(64) };
  let loads = 0;
  const load = async (selected: VerdictRecord) => { loads += 1; return patchFor(options, selected); };
  await assert.rejects(issueReviewedCandidate(request(options, badSignature), load));
  const untrustedFeature: Feature = { ...value.feature, origin: untrusted };
  const untrustedOptions = { ...options, featureMap: [untrustedFeature] };
  const untrustedResult = await issueReviewedCandidate(request(untrustedOptions, record), async (selected) => patchFor(untrustedOptions, selected));
  assert.equal(untrustedResult.valid, false);
  assert.equal(untrustedResult.receiptPath, undefined);
  assert.equal((await spawns(value.spawnLog)).length, 0);
  const untrustedDriverOptions = { ...options, drivers: [{ ...value.driver, origin: untrusted }] };
  const untrustedDriverResult = await issueReviewedCandidate(request(untrustedDriverOptions, record), async (selected) => patchFor(untrustedDriverOptions, selected));
  assert.equal(untrustedDriverResult.valid, false);
  assert.equal(untrustedDriverResult.receiptPath, undefined);
  const bugOptions = { ...options, drivers: [value.driver] };
  const bugResult = await issueReviewedCandidate(request(bugOptions, record, [workItem(value.root, record), bugItem(value.root, record.baseSha)]), async (selected) => patchFor(bugOptions, selected));
  assert.equal(bugResult.valid, false);
  assert.equal(bugResult.receiptPath, undefined);
  assert.equal(loads, 1);
  assert.equal((await spawns(value.spawnLog)).length, 0);
  assert.equal(await hasReceipt(options), false);
});

test('confirmation digest is stable until any hold is recorded or resolved', async () => {
  const checkReviewedCandidate = await reviewedCandidateChecker();
  const value = await fixture();
  await checkout(value.root, 'reviewed-topic');
  const { options } = value;
  const input = request(options, await signedRecord(value.root, options.baseSha, options.headSha));
  const digest = async () => (await checkReviewedCandidate(reloadRequest(input),
    async (selected) => ({ ...(await patchFor(options, selected)), protectedPaths: [] }))).confirmationDigest;
  const initial = await digest();
  assert.equal(await digest(), initial);
  const hold = await recordAutomationHold(input.holdDir, {
    revision: options.headSha, policyDigest: 'a'.repeat(64), featureId: 'unrelated', reason: 'ci',
  });
  const held = await digest();
  await resolveAutomationHold(input.holdDir, hold.id, 'operator', 'fixed');
  assert.equal(new Set([initial, held, await digest()]).size, 3);
});
