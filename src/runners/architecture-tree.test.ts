import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { deflateSync, inflateSync } from 'node:zlib';
import { execGit, tryCommitAllLooseSync, tryExecGitSyncInProcess } from '../core/git.js';
import { withAmbientEnv } from '../core/signing-env.js';
import { listArchitectureBlobs } from './architecture-tree.js';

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

async function repository(t: TestContext, format: 'sha1' | 'sha256' = 'sha1'): Promise<string> {
  const repo = await realpath(await mkdtemp(join(tmpdir(), 'svega-architecture-tree-test-')));
  t.after(() => rm(repo, { recursive: true, force: true }));
  assert.notEqual(tryExecGitSyncInProcess(repo, ['init', '-q', '-b', 'main', `--object-format=${format}`], isolatedGitEnv), undefined);
  assert.notEqual(tryExecGitSyncInProcess(repo, ['config', 'core.fileMode', 'true'], isolatedGitEnv), undefined);
  assert.notEqual(tryExecGitSyncInProcess(repo, ['config', 'core.symlinks', 'true'], isolatedGitEnv), undefined);
  return repo;
}

async function write(repo: string, path: string, body: string): Promise<void> {
  await mkdir(dirname(join(repo, path)), { recursive: true });
  await writeFile(join(repo, path), body);
}

function commitAll(repo: string): string {
  const sha = withAmbientEnv(isolatedGitEnv, () =>
    tryCommitAllLooseSync(repo, {
      message: 'c',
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

async function blobsOf(repo: string, commit: string): Promise<{ path: string; object: string }[]> {
  return [...await withAmbientEnv(isolatedGitEnv, () => listArchitectureBlobs(repo, commit))]
    .sort((a, b) => (a.path < b.path ? -1 : 1));
}

function expected(files: Readonly<Record<string, string>>, format: 'sha1' | 'sha256' = 'sha1'): { path: string; object: string }[] {
  return Object.entries(files)
    .map(([path, body]) => ({
      path,
      object: createHash(format).update(`blob ${Buffer.byteLength(body)}\0`).update(body).digest('hex'),
    }))
    .sort((a, b) => (a.path < b.path ? -1 : 1));
}

test('lists committed source blobs with nested, tab and LF paths intact', async (t) => {
  const repo = await repository(t);
  const sources = {
    'root.ts': 'root\n',
    'src/deep/er/nested.tsx': 'nested\n',
    'src/with\ttab.js': 'tab\n',
    'src/with\nfeed.mjs': 'feed\n',
    'src/with space "quoted" é.cts': 'quoted\n',
  };
  const windows = process.platform === 'win32';
  if (!windows) for (const [path, body] of Object.entries(sources)) await write(repo, path, body);
  const commit = windows ? commitObjects(repo, sources) : commitAll(repo);

  assert.deepEqual(await blobsOf(repo, commit), expected(sources));
});

test('keeps regular and executable files and drops symlinks, gitlinks and non-source files', async (t) => {
  const repo = await repository(t);
  await write(repo, 'plain.ts', 'plain\n');
  await write(repo, 'run.js', 'run\n');
  await chmod(join(repo, 'run.js'), 0o755);
  if (process.platform === 'win32') commitObjects(repo, { 'run.js': 'run\n' }, 'run.js');
  await write(repo, 'README.md', 'docs\n');
  await write(repo, 'data.json', '{}\n');
  await symlink('plain.ts', join(repo, 'link.ts'));
  const first = commitAll(repo);

  const firstRaw = inflateSync(readFileSync(join(repo, '.git', 'objects', first.slice(0, 2), first.slice(2))));
  const firstTree = /^commit \d+\0tree ([0-9a-f]{40})\n/.exec(firstRaw.subarray(0, 96).toString('latin1'))?.[1];
  assert.ok(firstTree !== undefined);
  const treeRaw = inflateSync(readFileSync(join(repo, '.git', 'objects', firstTree.slice(0, 2), firstTree.slice(2))));
  const treeBody = Buffer.concat([
    treeRaw.subarray(treeRaw.indexOf(0) + 1),
    Buffer.from('160000 vendor.ts\0', 'utf8'),
    Buffer.from(first, 'hex'),
  ]);
  const nextTree = writeLooseObject(repo, Buffer.concat([Buffer.from(`tree ${treeBody.length}\0`, 'latin1'), treeBody]));
  const commitBody = Buffer.from(
    `tree ${nextTree}\nparent ${first}\nauthor t <t@example.invalid> 0 +0000\ncommitter t <t@example.invalid> 0 +0000\n\ngitlink\n`,
    'utf8',
  );
  const commit = writeLooseObject(repo, Buffer.concat([Buffer.from(`commit ${commitBody.length}\0`, 'latin1'), commitBody]));
  writeFileSync(join(repo, '.git', 'refs', 'heads', 'main'), `${commit}\n`);

  const listing = await withAmbientEnv(isolatedGitEnv, () => execGit(repo, ['ls-tree', '-r', '-z', '--full-tree', commit]));
  const selected = listing
    .split('\0')
    .filter(Boolean)
    .filter((line) => ['link.ts', 'run.js', 'vendor.ts'].includes(line.split('\t')[1] ?? ''))
    .map((line) => line.slice(0, 6));
  assert.deepEqual(selected, ['120000', '100755', '160000']);

  assert.deepEqual(await blobsOf(repo, commit), expected({ 'plain.ts': 'plain\n', 'run.js': 'run\n' }));
});

test('reads the committed snapshot, not the index or the working tree', async (t) => {
  const repo = await repository(t);
  await write(repo, 'src/edited.ts', 'before\n');
  await write(repo, 'src/removed.ts', 'removed\n');
  const commit = commitAll(repo);
  await write(repo, 'src/edited.ts', 'after\n');
  await rm(join(repo, 'src/removed.ts'));
  await write(repo, 'src/staged.ts', 'staged\n');
  assert.notEqual(tryExecGitSyncInProcess(repo, ['add', '-A'], isolatedGitEnv), undefined);
  await write(repo, 'src/untracked.ts', 'untracked\n');

  assert.deepEqual(await blobsOf(repo, commit), expected({ 'src/edited.ts': 'before\n', 'src/removed.ts': 'removed\n' }));
});

test('lists the whole tree with repository-relative paths when given a subdirectory', async (t) => {
  const repo = await repository(t);
  await write(repo, 'top.ts', 'top\n');
  await write(repo, 'src/inner.ts', 'inner\n');
  const commit = commitAll(repo);

  assert.deepEqual(await blobsOf(join(repo, 'src'), commit), expected({ 'top.ts': 'top\n', 'src/inner.ts': 'inner\n' }));
});

test('accepts a 64 character object id from a sha256 repository', async (t) => {
  const repo = await repository(t, 'sha256');
  await write(repo, 'a.ts', 'a\n');
  const commit = commitAll(repo);
  assert.equal(commit.length, 64);

  assert.deepEqual(await blobsOf(repo, commit), expected({ 'a.ts': 'a\n' }, 'sha256'));
});

test('rejects anything but a full lowercase commit id before touching the repository', async () => {
  const missing = join(tmpdir(), 'svega-architecture-tree-test-missing', 'repo');
  const invalid = [
    '', 'HEAD', 'main', '--output=x', 'a'.repeat(7), 'a'.repeat(39), 'a'.repeat(41), 'a'.repeat(63), 'a'.repeat(65),
    'A'.repeat(40), 'g'.repeat(40), `${'a'.repeat(40)}\n`, ` ${'a'.repeat(40)}`, `${'a'.repeat(40)}^{tree}`,
  ];
  for (const commit of invalid) {
    await assert.rejects(listArchitectureBlobs(missing, commit), /Invalid commit id/, JSON.stringify(commit));
  }
  await assert.rejects(listArchitectureBlobs(missing, 'a'.repeat(40)), { code: 'ENOENT' });
});
