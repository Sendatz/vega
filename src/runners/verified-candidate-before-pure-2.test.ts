import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, readdir, symlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { issueVerifiedCandidate } from './verified-candidate.js';
import { fixture } from './verified-candidate.test.fixture.js';

test('G4d creates nothing through a cache child that redirects into the target checkout', async () => {
  const { options, root, spawnLog } = await fixture();
  const target = join(root, 'redirected');
  await mkdir(target);
  const children = [
    ['runs'], ['verified-candidates'], ['verified-candidates', options.headSha],
    ['verified-candidates', options.headSha, 'blobs'],
  ];
  for (const destination of [target, join(target, 'dangling')]) {
    for (const [index, child] of children.entries()) {
      const cacheRoot = join(dirname(root), `cache-${index}-${destination === target ? 'live' : 'dangling'}`);
      const link = join(cacheRoot, ...child);
      await mkdir(dirname(link), { recursive: true });
      await symlink(destination, link);
      const result = await issueVerifiedCandidate({ ...options, cacheRoot });
      assert.equal(result.valid, false, child.join('/'));
      assert.match(result.reasons.join('\n'), /Cache path is not a plain directory/, child.join('/'));
      assert.deepEqual(await readdir(target), [], child.join('/'));
      assert.equal(existsSync(spawnLog), false, child.join('/'));
    }
  }
});
