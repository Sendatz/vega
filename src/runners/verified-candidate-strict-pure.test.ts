import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { checkVerifiedCandidate } from './verified-candidate.js';
import { fixture } from './verified-candidate.test.fixture.js';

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
