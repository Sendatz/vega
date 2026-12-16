import assert from 'node:assert/strict';
import { readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { checkVerifiedCandidate, issueVerifiedCandidate } from './verified-candidate.js';
import { fixture, spawns } from './verified-candidate.test.fixture.js';

test('H04c strict reload verifies valid evidence without materializing or changing it', async () => {
  const { options, spawnLog } = await fixture();
  const issued = await issueVerifiedCandidate(options);
  assert.equal(issued.valid, true, issued.reasons.join(' '));
  const receiptPath = issued.receiptPath ?? '';
  const before = await readFile(receiptPath, 'utf8');
  assert.deepEqual(await checkVerifiedCandidate({ ...options, materialize: true }, 'throw'), issued);
  assert.equal(await readFile(receiptPath, 'utf8'), before);
  assert.equal((await spawns(spawnLog)).length, 1);
});

test('H04c strict reload turns missing and malformed receipts into actionable denials', async () => {
  const { options } = await fixture();
  const issued = await issueVerifiedCandidate(options);
  const receiptPath = issued.receiptPath ?? '';
  await rm(receiptPath);
  const missing = await checkVerifiedCandidate(options, 'throw');
  assert.equal(missing.valid, false);
  assert.ok(missing.reasons.some((reason) => reason.length > 0));
  assert.match(missing.reasons.join('\n'), /missing: receipt\.json/);
  await writeFile(receiptPath, '{');
  const malformed = await checkVerifiedCandidate(options, 'throw');
  assert.equal(malformed.valid, false);
  assert.ok(malformed.reasons.some((reason) => reason.length > 0));
  assert.match(malformed.reasons.join('\n'), /malformed/);
});

test('H04c strict reload denies altered and stale receipts with reasons', async () => {
  const { options } = await fixture();
  const issued = await issueVerifiedCandidate(options);
  const receiptPath = issued.receiptPath ?? '';
  const original = await readFile(receiptPath, 'utf8');
  const stored = JSON.parse(original) as { observations: { observed: string }[] };
  const observed = stored.observations[0]?.observed ?? '';
  const blobPath = join(dirname(receiptPath), observed);
  const blob = await readFile(blobPath);
  await writeFile(blobPath, 'altered');
  const altered = await checkVerifiedCandidate(options, 'throw');
  assert.equal(altered.valid, false);
  assert.ok(altered.reasons.some((reason) => reason.length > 0));
  assert.match(altered.reasons.join('\n'), /altered/);
  await writeFile(blobPath, blob);
  const stale = await checkVerifiedCandidate({ ...options, policyDigest: 'f'.repeat(64) }, 'throw');
  assert.equal(stale.valid, false);
  assert.ok(stale.reasons.some((reason) => reason.length > 0));
});

test('H04c strict reload propagates bad revisions and ENOTDIR while report mode returns denials', async () => {
  const { options, parent } = await fixture();
  const badRevision = { ...options, headSha: 'not-a-revision' };
  const revisionReport = await checkVerifiedCandidate(badRevision);
  assert.equal(revisionReport.valid, false);
  await assert.rejects(checkVerifiedCandidate(badRevision, 'throw'));

  const file = join(parent, 'not-a-directory');
  await writeFile(file, 'file');
  const badInput = { ...options, cacheRoot: join(file, 'cache') };
  const inputReport = await checkVerifiedCandidate(badInput);
  assert.equal(inputReport.valid, false);
  await assert.rejects(checkVerifiedCandidate(badInput, 'throw'), { code: 'ENOTDIR' });
});
