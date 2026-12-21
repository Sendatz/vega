import assert from 'node:assert/strict';

import { execFileSync } from 'node:child_process';

import { chmod, mkdir, readFile, readdir, readlink, writeFile } from 'node:fs/promises';

import { delimiter, join } from 'node:path';

import { after, before, test } from 'node:test';

import { withCandidate } from './candidate.js';

import { aliases, assertCleanCheckout, assertRejected, collisions, commitOf, enterCandidateCheckoutGitEnv, fixture, leaveCandidateCheckoutGitEnv, writeLooseBlob, writeRawTreeEntries, writeTree, type Blob } from './candidate-checkout.test.fixture.js';

before(() => enterCandidateCheckoutGitEnv());

after(() => leaveCandidateCheckoutGitEnv());

test('keeps receipt signing variables out of every Git child', { skip: process.platform === 'win32' }, async (t) => {
  const { root, input } = await fixture(t);
  const signing = ['SVEGA_SIGNING_KEY', 'SVEGA_VERIFIER_SIGNING_KEY', 'SVEGA_ROOT_SIGNING_KEY', 'SVEGA_EXPECTED_JSON', 'SVEGA_BEFORE_JSON'];
  const control = 'SVEGA_TEST_CONTROL';
  const realGit = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
  const bin = join(root, 'spy bin');
  const log = join(root, 'spy.log');
  await mkdir(bin);
  const probes = [...signing, control].map((name) => `[ -n "\${${name}+x}" ] && seen="$seen ${name}"`);
  await writeFile(join(bin, 'git'), ['#!/bin/sh', 'seen=', ...probes, `echo "$3$seen" >> '${log}'`, `exec '${realGit}' "$@"`, ''].join('\n'));
  await chmod(join(bin, 'git'), 0o755);
  const saved = new Map(['PATH', control, ...signing].map((name) => [name, process.env[name]]));
  t.after(() => {
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
  for (const name of [control, ...signing]) process.env[name] = 'synthetic-marker';
  process.env['PATH'] = `${bin}${delimiter}${process.env['PATH'] ?? ''}`;

  await withCandidate({ ...input, materialize: true }, async () => undefined);

  const calls = (await readFile(log, 'utf8')).trim().split('\n');
  assert.ok(calls.some((call) => call.startsWith('reset ')));
  assert.deepEqual(calls.filter((call) => call.split(' ').slice(1).join(' ') !== control), []);
  for (const name of signing) assert.equal(process.env[name], 'synthetic-marker');
});

for (const { name, names, tree } of collisions) {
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

test('materializes symlinks, submodules, equal peers and decomposed names as stored', async (t) => {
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

test('refuses a checkout that is not clean', { skip: process.platform === 'win32' }, async (t) => {
  const f = await fixture(t);
  const realGit = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
  const bin = join(f.root, 'stray bin');
  await mkdir(bin);
  await writeFile(join(bin, 'git'), ['#!/bin/sh', `'${realGit}' "$@" || exit`, '[ "$3" != reset ] || : > stray', ''].join('\n'));
  await chmod(join(bin, 'git'), 0o755);
  const path = process.env['PATH'] ?? '';
  t.after(() => { process.env['PATH'] = path; });
  process.env['PATH'] = `${bin}${delimiter}${path}`;
  await assertRejected(f, f.head, /not clean/);
});
