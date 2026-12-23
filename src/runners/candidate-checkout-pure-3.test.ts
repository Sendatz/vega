import assert from 'node:assert/strict';

import { readdir, readlink, writeFile } from 'node:fs/promises';

import { join } from 'node:path';

import { after, before, test } from 'node:test';

import { withCandidate } from './candidate.js';

import {
  aliases,
  assertCleanCheckout,
  assertRejected,
  collisions,
  commitOf,
  enterCandidateCheckoutGitEnv,
  fixture,
  leaveCandidateCheckoutGitEnv,
  writeLooseBlob,
  writeRawTreeEntries,
  writeTree,
  type Blob,
} from './candidate-checkout.test.fixture.js';

before(() => enterCandidateCheckoutGitEnv());

after(() => leaveCandidateCheckoutGitEnv());

for (const { name, names, tree } of collisions.slice(6)) {
  test(`materializes distinct files or nothing: ${name}`, async (t) => {
    const f = await fixture(t);
    const headSha = commitOf(f.repo, f.base, writeTree(f.repo, tree));
    if (await aliases(f.root, ...names)) return assertRejected(f, headSha, /materialize/);
    let calls = 0;
    await withCandidate({ ...f.input, headSha, materialize: true }, async (c) => {
      calls++;
      assertCleanCheckout(c);
    });
    assert.equal(calls, 1);
  });
}

test('materializes symlinks, submodules, equal peers and decomposed names as stored', { skip: process.platform === 'win32' }, async (t) => {
  const { repo, root, base, input } = await fixture(t);
  const outside = join(root, 'outside');
  await writeFile(outside, 'o\n');
  const link = (body: string): Blob => ({ body, mode: '120000' });
  const headSha = commitOf(repo, base, writeTree(repo, {
    one: { same: 's\n' }, two: { same: 's\n' }, 'é': 'd\n', 'sp ace\n"q"': 'q\n',
    first: link(outside), second: link(outside), dangling: link('missing'), module: { gitlink: base },
  }));
  await withCandidate({ ...input, headSha, materialize: true }, async (c) => {
    assert.equal(await readlink(join(c.repoRoot, 'first')), outside);
    assert.equal(await readlink(join(c.repoRoot, 'dangling')), 'missing');
    assert.deepEqual(await readdir(join(c.repoRoot, 'module')), []);
    assert.ok((await readdir(c.repoRoot)).includes('é'));
    assertCleanCheckout(c);
  });
});

test('handles a name that is not UTF-8 by its bytes', async (t) => {
  const { repo, root, base, input } = await fixture(t);
  const name = Buffer.from([0xff]);
  const probe = Buffer.concat([Buffer.from(`${root}/`), name]);
  const supported = await writeFile(probe, '').then(() => true, () => false);
  const blob = writeLooseBlob(repo, 'x\n');
  const tree = writeRawTreeEntries(repo, [{ mode: '100644', name, oid: blob }]);
  const sha = commitOf(repo, base, tree);
  let calls = 0;
  const run = withCandidate({ ...input, headSha: sha, trunkSha: sha, materialize: true }, async () => { calls++; });
  if (supported) await run;
  else await assert.rejects(run);
  assert.equal(calls, supported ? 1 : 0);
});
