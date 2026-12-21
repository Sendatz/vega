import assert from 'node:assert/strict';

import { writeFile } from 'node:fs/promises';

import { join } from 'node:path';

import { test } from 'node:test';

import type { VerdictRecord } from './types.js';

import { fixture, spawns } from './runners/verified-candidate.test.fixture.js';

import { issueReviewedCandidate } from './cli-features.js';

import { hasReceipt, patchFor, request, signedRecord } from './cli-verify-features.test.fixture.js';

test('rejects an older signed base without launching a driver', async () => {
  const value = await fixture();
  const trunkSha = await value.commit('main', { 'src/trunk.txt': 'trunk-only\n' });
  await writeFile(join(value.root, '.git', 'refs', 'heads', 'reviewed-topic'), `${trunkSha}\n`);
  const rebasedHead = await value.commit('reviewed-topic', { 'src/app.txt': 'fixed\n' });
  const options = { ...value.options, headSha: rebasedHead, trunkSha };
  const record = await signedRecord(value.root, value.options.baseSha, options.headSha);
  let loads = 0;
  const makeOldBase = async (selected: VerdictRecord) => {
    loads += 1;
    return patchFor(options, selected);
  };
  await assert.rejects(issueReviewedCandidate(request(options, record), makeOldBase));
  assert.equal(loads, 1);
  assert.equal((await spawns(value.spawnLog)).length, 0);
  assert.equal(await hasReceipt(options), false);
});

test('rejects a loader that dirties a clean checkout at the signed merge base without launching a driver', async () => {
  const value = await fixture();
  const trunkSha = await value.commit('main', { 'src/trunk.txt': 'trunk-only\n' });
  await writeFile(join(value.root, '.git', 'refs', 'heads', 'reviewed-topic'), `${trunkSha}\n`);
  const headSha = await value.commit('reviewed-topic', { 'src/app.txt': 'fixed\n' });
  const options = { ...value.options, baseSha: trunkSha, headSha, trunkSha };
  const record = await signedRecord(value.root, trunkSha, headSha);
  let loads = 0;
  await assert.rejects(issueReviewedCandidate(request(options, record), async (selected) => {
    loads += 1;
    assert.equal(selected, record);
    await writeFile(`${value.root}/dirty.txt`, 'loader dirtied checkout');
    return patchFor(options, selected);
  }), { message: 'The repository root must remain a clean checkout at the expected head before candidate issuance.' });
  assert.equal(loads, 1);
  assert.equal((await spawns(value.spawnLog)).length, 0);
  assert.equal(await hasReceipt(options), false);
});
