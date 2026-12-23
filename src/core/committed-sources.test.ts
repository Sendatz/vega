import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { deflateSync, inflateSync } from 'node:zlib';
import { readCommittedSources } from './committed-sources.js';
import { execGit, tryCommitAllLooseSync, tryExecGitSyncInProcess } from './git.js';
import { withAmbientEnv } from './signing-env.js';

const isolatedGitEnv: NodeJS.ProcessEnv = {
  PATH: `${dirname(process.execPath)}${delimiter}/usr/bin${delimiter}/bin`,
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_ATTR_NOSYSTEM: '1',
};

function writeLooseObject(repo: string, payload: Buffer, format: 'sha1' | 'sha256' = 'sha1'): string {
  const oid = createHash(format).update(payload).digest('hex');
  const bucket = join(repo, '.git', 'objects', oid.slice(0, 2));
  const dest = join(bucket, oid.slice(2));
  if (!existsSync(dest)) {
    mkdirSync(bucket, { recursive: true });
    writeFileSync(dest, deflateSync(payload));
  }
  return oid;
}

function readCommitTreeOid(repo: string, commitSha: string): string {
  const raw = inflateSync(readFileSync(join(repo, '.git', 'objects', commitSha.slice(0, 2), commitSha.slice(2))));
  const tree = /^commit \d+\0tree ([0-9a-f]{40}|[0-9a-f]{64})\n/.exec(raw.subarray(0, 128).toString('latin1'))?.[1];
  assert.ok(tree !== undefined);
  return tree;
}

async function repository(t: TestContext, format: 'sha1' | 'sha256' = 'sha1'): Promise<string> {
  const repo = await realpath(await mkdtemp(join(tmpdir(), 'svega-committed-sources-test-')));
  t.after(() => rm(repo, { recursive: true, force: true }));
  assert.notEqual(tryExecGitSyncInProcess(repo, ['init', '-q', '-b', 'main', `--object-format=${format}`], isolatedGitEnv), undefined);
  assert.notEqual(tryExecGitSyncInProcess(repo, ['config', 'core.fileMode', 'true'], isolatedGitEnv), undefined);
  assert.notEqual(tryExecGitSyncInProcess(repo, ['config', 'core.symlinks', 'true'], isolatedGitEnv), undefined);
  return repo;
}

async function write(repo: string, path: string, body: string | Buffer): Promise<void> {
  await mkdir(dirname(join(repo, path)), { recursive: true });
  await writeFile(join(repo, path), body);
}

function commitAll(repo: string): string {
  const sha = withAmbientEnv(isolatedGitEnv, () =>
    tryCommitAllLooseSync(repo, {
      message: 'c',
      allowEmpty: true,
      authorName: 't',
      authorEmail: 't@example.invalid',
    }));
  assert.ok(sha !== undefined);
  return sha;
}

function commitObjects(repo: string, sources: Readonly<Record<string, string>>, executable?: string): string {
  const run = (...args: string[]) => assert.notEqual(tryExecGitSyncInProcess(repo, args, isolatedGitEnv), undefined);
  for (const [path, body] of Object.entries(sources)) {
    const oid = writeLooseObject(repo, Buffer.from(`blob ${Buffer.byteLength(body)}\0${body}`));
    run('update-index', '--add', '--cacheinfo', path === executable ? '100755' : '100644', oid, path);
  }
  run('-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-q', '-m', 'c');
  return readFileSync(join(repo, '.git', 'refs', 'heads', 'main'), 'utf8').trim();
}

const readCommitted = (repo: string, sha: string, files: readonly string[]) =>
  withAmbientEnv(isolatedGitEnv, () => readCommittedSources(repo, sha, files));

async function read(repo: string, sha: string, files: readonly string[]): Promise<Record<string, string>> {
  return Object.fromEntries(await readCommitted(repo, sha, files));
}

test('returns exact committed contents for special paths, executables and duplicates', async (t) => {
  const repo = await repository(t);
  const sources = {
    'plain.ts': 'export const a = 1;\r\n\r\n',
    'no-newline.ts': '\ufeffexport const bom = 1;',
    'empty.ts': '',
    'run.ts': '#!/usr/bin/env node\n',
    'src/with space/a b.ts': 'space\n',
    'src/日本 語/plain.ts': 'sibling unicode\n',
    'src/co:lon.ts': 'colon\n',
    'src/with\ttab.ts': 'tab\n',
    'src/with\nline.ts': 'line\n',
    '-option.ts': 'option\n',
    ':(glob)*.ts': 'pathspec\n',
  };
  const windows = process.platform === 'win32';
  if (windows) await mkdir(join(repo, 'src'));
  else for (const [path, body] of Object.entries(sources)) await write(repo, path, body);
  if (!windows) await chmod(join(repo, 'run.ts'), 0o755);
  const sha = windows ? commitObjects(repo, sources, 'run.ts') : commitAll(repo);
  const listing = await withAmbientEnv(isolatedGitEnv, () => execGit(repo, ['ls-tree', '-r', '-z', '--full-tree', sha]));
  assert.ok(listing.split('\0').some((line) => line.startsWith('100755 ') && line.endsWith('\trun.ts')));

  const paths = Object.keys(sources);
  assert.deepEqual(await read(repo, sha, [...paths, ...paths]), sources);
  assert.deepEqual(await read(join(repo, 'src'), sha, ['plain.ts']), { 'plain.ts': sources['plain.ts'] });
});

test('ignores worktree, index and later commits and leaves them untouched', async (t) => {
  const repo = await repository(t);
  await write(repo, 'modified.ts', 'base\n');
  await write(repo, 'staged.ts', 'base staged\n');
  await write(repo, 'deleted.ts', 'still in base\n');
  const base = commitAll(repo);
  await rm(join(repo, 'deleted.ts'));
  await write(repo, 'later.ts', 'later\n');
  const later = commitAll(repo);
  await write(repo, 'modified.ts', 'dirty\n');
  await write(repo, 'staged.ts', 'dirty staged\n');
  assert.notEqual(tryExecGitSyncInProcess(repo, ['add', 'staged.ts'], isolatedGitEnv), undefined);
  await write(repo, 'untracked.ts', 'untracked\n');
  const before = await withAmbientEnv(isolatedGitEnv, () => execGit(repo, ['status', '--porcelain=v1', '-z', '-uall']));
  const files = ['modified.ts', 'staged.ts', 'deleted.ts', 'later.ts', 'untracked.ts'];

  assert.deepEqual(await read(repo, base, files), {
    'modified.ts': 'base\n', 'staged.ts': 'base staged\n', 'deleted.ts': 'still in base\n',
  });
  assert.deepEqual(await read(repo, later, files), {
    'modified.ts': 'base\n', 'staged.ts': 'base staged\n', 'later.ts': 'later\n',
  });
  assert.equal(await withAmbientEnv(isolatedGitEnv, () => execGit(repo, ['status', '--porcelain=v1', '-z', '-uall'])), before);
});

test('omits symlinks, submodules, directories and inexact names', async (t) => {
  const repo = await repository(t);
  await write(repo, 'src/real.ts', 'real\n');
  await symlink('src/real.ts', join(repo, 'link.ts'));
  const first = commitAll(repo);
  const firstTree = readCommitTreeOid(repo, first);
  const treeRaw = inflateSync(readFileSync(join(repo, '.git', 'objects', firstTree.slice(0, 2), firstTree.slice(2))));
  const entries = [
    Buffer.concat([Buffer.from('120000 link.ts\0', 'utf8'), createHash('sha1').update('blob 11\0src/real.ts').digest()]),
    Buffer.concat([Buffer.from('160000 module.ts\0', 'utf8'), Buffer.from(first, 'hex')]),
    treeRaw.subarray(treeRaw.indexOf(0x34)),
  ];
  const treeBody = Buffer.concat(entries);
  const nextTree = writeLooseObject(repo, Buffer.concat([Buffer.from(`tree ${treeBody.length}\0`, 'latin1'), treeBody]));
  const commitBody = Buffer.from(
    `tree ${nextTree}\nparent ${first}\nauthor t <t@example.invalid> 0 +0000\ncommitter t <t@example.invalid> 0 +0000\n\nsubmodule\n`,
    'utf8',
  );
  const sha = writeLooseObject(repo, Buffer.concat([Buffer.from(`commit ${commitBody.length}\0`, 'latin1'), commitBody]));

  const files = ['link.ts', 'module.ts', 'src', 'real.ts', './src/real.ts', 'src/../src/real.ts', 'SRC/real.ts', 'src/*.ts', 'absent.ts', ''];
  assert.deepEqual(await read(repo, sha, files), {});
  assert.deepEqual(await read(repo, sha, []), {});
});

test('rejects anything but the full id of a present commit', async (t) => {
  const repo = await repository(t);
  await write(repo, 'a.ts', 'a\n');
  const sha = commitAll(repo);
  const tagBody = Buffer.from(`object ${sha}\ntype commit\ntag v1\ntagger t <t@example.invalid> 0 +0000\n\ntag\n`, 'utf8');
  const tagOid = writeLooseObject(repo, Buffer.concat([Buffer.from(`tag ${tagBody.length}\0`, 'latin1'), tagBody]));
  writeFileSync(join(repo, '.git', 'refs', 'tags', 'v1'), `${tagOid}\n`);
  const branch = (tryExecGitSyncInProcess(repo, ['symbolic-ref', '--short', 'HEAD'], isolatedGitEnv) ?? '').trim();
  const invalid = [
    'HEAD', branch, 'v1', '', sha.slice(0, 12), sha.toUpperCase(), `${sha}^{commit}`, `${sha}\n`, `--${sha}`,
    '0'.repeat(40), '0'.repeat(64),
    tagOid,
    readCommitTreeOid(repo, sha),
    createHash('sha1').update('blob 2\0a\n').digest('hex'),
  ];
  for (const id of invalid) {
    await assert.rejects(readCommitted(repo, id, ['a.ts']), id);
    await assert.rejects(readCommitted(repo, id, []), id);
  }
});

test('requires all 64 characters in a SHA-256 repository', async (t) => {
  const repo = await repository(t, 'sha256');
  await write(repo, 'a.ts', 'a\n');
  const sha = commitAll(repo);

  assert.equal(sha.length, 64);
  assert.deepEqual(await read(repo, sha, ['a.ts']), { 'a.ts': 'a\n' });
  await assert.rejects(readCommitted(repo, sha.slice(0, 40), ['a.ts']));
});

test('reads the pinned objects even when replace refs exist', async (t) => {
  const repo = await repository(t);
  await write(repo, 'a.ts', 'original\n');
  const sha = commitAll(repo);
  await write(repo, 'a.ts', 'replacement\n');
  const other = commitAll(repo);
  await mkdir(join(repo, '.git', 'refs', 'replace'), { recursive: true });
  await writeFile(join(repo, '.git', 'refs', 'replace', sha), `${other}\n`);

  assert.deepEqual(await read(repo, sha, ['a.ts']), { 'a.ts': 'original\n' });
});

test('throws when a blob cannot be read exactly', async (t) => {
  const repo = await repository(t);
  await write(repo, 'binary.ts', Buffer.from([0x61, 0xff, 0x0a]));
  await write(repo, 'gone.ts', 'gone\n');
  await write(repo, 'kept.ts', 'kept\n');
  const sha = commitAll(repo);
  const object = createHash('sha1').update('blob 5\0gone\n').digest('hex');
  await rm(join(repo, '.git', 'objects', object.slice(0, 2), object.slice(2)), { force: true });

  await assert.rejects(readCommitted(repo, sha, ['binary.ts']), /binary\.ts/);
  await assert.rejects(readCommitted(repo, sha, ['kept.ts', 'gone.ts']));
  await assert.rejects(readCommitted(repo, sha, ['bad\ufffd.ts']), /bad/);
  assert.deepEqual(await read(repo, sha, ['kept.ts']), { 'kept.ts': 'kept\n' });
});
