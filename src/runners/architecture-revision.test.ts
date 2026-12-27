import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { deflateSync } from 'node:zlib';
import { execGit, tryCommitAllLooseSync } from '../core/git.js';
import { tryExecFixtureGitSync as tryExecGitSyncInProcess } from '../core/git-operations.test.fixture.js';
import { withAmbientEnv } from '../core/signing-env.js';
import { resolveArchitectureCommit } from './architecture-revision.js';

const isolatedGitEnv: NodeJS.ProcessEnv = {
  PATH: `${dirname(process.execPath)}${delimiter}/usr/bin${delimiter}/bin`,
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_ATTR_NOSYSTEM: '1',
};

const resolveArch = (repo: string, rev: string) =>
  withAmbientEnv(isolatedGitEnv, () => resolveArchitectureCommit(repo, rev));

function writeAnnotatedTag(
  repo: string,
  tagName: string,
  targetOid: string,
  targetType: 'commit' | 'tag' = 'commit',
): string {
  const body = Buffer.from(
    `object ${targetOid}\ntype ${targetType}\ntag ${tagName}\ntagger t <t@example.invalid> 0 +0000\n\n${tagName}\n`,
    'utf8',
  );
  const payload = Buffer.concat([Buffer.from(`tag ${body.length}\0`, 'latin1'), body]);
  const oid = createHash('sha1').update(payload).digest('hex');
  const bucket = join(repo, '.git', 'objects', oid.slice(0, 2));
  const dest = join(bucket, oid.slice(2));
  if (!existsSync(dest)) {
    mkdirSync(bucket, { recursive: true });
    writeFileSync(dest, deflateSync(payload));
  }
  mkdirSync(join(repo, '.git', 'refs', 'tags'), { recursive: true });
  writeFileSync(join(repo, '.git', 'refs', 'tags', tagName), `${oid}\n`);
  return oid;
}

async function commit(repo: string, body: string, fileName = 'a.txt'): Promise<string> {
  await writeFile(join(repo, fileName), body);
  const sha = withAmbientEnv(isolatedGitEnv, () =>
    tryCommitAllLooseSync(repo, {
      message: body,
      authorName: 't',
      authorEmail: 't@example.invalid',
    }));
  assert.ok(sha !== undefined);
  return sha;
}

async function fixture(
  t: TestContext,
  objectFormat: 'sha1' | 'sha256' = 'sha1',
): Promise<{ repo: string; base: string; head: string }> {
  const repo = await realpath(await mkdtemp(join(tmpdir(), 'svega-architecture-revision-')));
  t.after(() => rm(repo, { recursive: true, force: true }));
  assert.notEqual(tryExecGitSyncInProcess(repo, ['init', '-q', '-b', 'main', `--object-format=${objectFormat}`], isolatedGitEnv), undefined);
  const base = await commit(repo, 'base\n');
  if (objectFormat === 'sha1') {
    assert.notEqual(tryExecGitSyncInProcess(repo, ['checkout', '-q', '-b', 'topic'], isolatedGitEnv), undefined);
    const head = await commit(repo, 'head\n');
    assert.notEqual(tryExecGitSyncInProcess(repo, ['checkout', '-q', 'main'], isolatedGitEnv), undefined);
    return { repo, base, head };
  }
  writeFileSync(join(repo, '.git', 'refs', 'heads', 'topic'), `${base}\n`);
  writeFileSync(join(repo, '.git', 'HEAD'), 'ref: refs/heads/topic\n');
  const head = await commit(repo, 'head\n');
  writeFileSync(join(repo, '.git', 'HEAD'), 'ref: refs/heads/main\n');
  await writeFile(join(repo, 'a.txt'), 'base\n');
  return { repo, base, head };
}

async function snapshot(repo: string): Promise<string[]> {
  return [
    await withAmbientEnv(isolatedGitEnv, () => execGit(repo, ['--no-optional-locks', 'status', '--porcelain=v1', '-z', '-uall'])),
    await withAmbientEnv(isolatedGitEnv, () => execGit(repo, ['for-each-ref'])),
    await withAmbientEnv(isolatedGitEnv, () => execGit(repo, ['symbolic-ref', 'HEAD'])),
    (await readFile(join(repo, '.git', 'index'))).toString('base64'),
    await readFile(join(repo, 'a.txt'), 'utf8'),
    await readFile(join(repo, 'untracked.txt'), 'utf8'),
  ];
}

test('resolves branches, tags and commit IDs to full commit IDs', async (t) => {
  const { repo, base, head } = await fixture(t);
  writeFileSync(join(repo, '.git', 'refs', 'tags', 'light'), `${base}\n`);
  writeAnnotatedTag(repo, 'annotated', head);

  assert.equal(await resolveArch(repo, 'main'), base);
  assert.equal(await resolveArch(repo, 'topic'), head);
  assert.equal(await resolveArch(repo, 'light'), base);
  assert.equal(await resolveArch(repo, 'annotated'), head);
  assert.equal(await resolveArch(repo, head.slice(0, 12)), head);
});

test('resolves a full 64 character commit ID in a SHA-256 repository', async (t) => {
  const { repo, head } = await fixture(t, 'sha256');

  assert.equal(head.length, 64);
  assert.equal(await resolveArch(repo, 'topic'), head);
});

test('rejects names that do not identify a commit', async (t) => {
  const { repo } = await fixture(t);
  const blob = createHash('sha1').update('blob 5\0base\n').digest('hex');

  await assert.rejects(resolveArch(repo, 'no-such-branch'), /rev-parse/);
  await assert.rejects(resolveArch(repo, blob), /rev-parse/);
});

test('rejects empty and option-like revisions before running git', async () => {
  const missing = join(tmpdir(), 'svega-architecture-revision-missing', 'repo');

  for (const rev of ['', '-', '--all', '--output=owned']) {
    await assert.rejects(resolveArch(missing, rev), { message: `Invalid git revision "${rev}"` });
  }
});

test('leaves a dirty working tree, index and refs unchanged', async (t) => {
  const { repo, head } = await fixture(t);
  await writeFile(join(repo, 'a.txt'), 'staged\n');
  assert.notEqual(tryExecGitSyncInProcess(repo, ['add', 'a.txt'], isolatedGitEnv), undefined);
  await writeFile(join(repo, 'a.txt'), 'unstaged\n');
  await writeFile(join(repo, 'untracked.txt'), 'untracked\n');
  const before = await snapshot(repo);

  assert.equal(await resolveArch(repo, 'topic'), head);
  await assert.rejects(resolveArch(repo, 'no-such-branch'), /rev-parse/);

  assert.deepEqual(await snapshot(repo), before);
});

test('rejects a tree path even when a file name ends in the commit peel suffix', async (t) => {
  const { repo } = await fixture(t);
  await commit(repo, 'literal\n', 'file^{commit}');

  await assert.rejects(resolveArch(repo, 'HEAD:file'), /rev-parse/);

  await commit(repo, 'plain\n', 'file');

  await assert.rejects(resolveArch(repo, 'HEAD:file'), /rev-parse/);
});

test('resolves symbolic refs and annotated tags of tags to commits', async (t) => {
  const { repo, base, head } = await fixture(t);
  const innerTagOid = writeAnnotatedTag(repo, 'inner', head, 'commit');
  writeAnnotatedTag(repo, 'outer', innerTagOid, 'tag');
  assert.notEqual(tryExecGitSyncInProcess(repo, ['symbolic-ref', 'refs/heads/alias', 'refs/heads/topic'], isolatedGitEnv), undefined);

  assert.equal(await resolveArch(repo, 'HEAD'), base);
  assert.equal(await resolveArch(repo, 'alias'), head);
  assert.equal(await resolveArch(repo, 'outer'), head);
});
