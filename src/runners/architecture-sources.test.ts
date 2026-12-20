import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { deflateSync, inflateSync } from 'node:zlib';
import { tryCommitAllLooseSync, tryExecGitSyncInProcess, tryResolveLooseHeadSync } from '../core/git.js';
import { withAmbientEnv } from '../core/signing-env.js';
import { readArchitectureSources } from './architecture-sources.js';

const isolatedGitEnv: NodeJS.ProcessEnv = {
  PATH: `${dirname(process.execPath)}${delimiter}/usr/bin${delimiter}/bin`,
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_ATTR_NOSYSTEM: '1',
};

const objectFormats = [['sha1', 40], ['sha256', 64]] as const;

function writeLooseObject(repo: string, payload: Buffer, format: 'sha1' | 'sha256'): string {
  const oid = createHash(format).update(payload).digest('hex');
  const bucket = join(repo, '.git', 'objects', oid.slice(0, 2));
  const dest = join(bucket, oid.slice(2));
  if (!existsSync(dest)) {
    mkdirSync(bucket, { recursive: true });
    writeFileSync(dest, deflateSync(payload));
  }
  return oid;
}

function readLooseType(repo: string, oid: string): string {
  const raw = inflateSync(readFileSync(join(repo, '.git', 'objects', oid.slice(0, 2), oid.slice(2))));
  return raw.subarray(0, raw.indexOf(0x20)).toString('latin1');
}

function readCommitTreeOid(repo: string, commitSha: string): string {
  const raw = inflateSync(readFileSync(join(repo, '.git', 'objects', commitSha.slice(0, 2), commitSha.slice(2))));
  const tree = /^commit \d+\0tree ([0-9a-f]{40}|[0-9a-f]{64})\n/.exec(raw.subarray(0, 128).toString('latin1'))?.[1];
  assert.ok(tree !== undefined);
  return tree;
}

async function repository(t: TestContext, format: 'sha1' | 'sha256' = 'sha1'): Promise<string> {
  const repo = await realpath(await mkdtemp(join(tmpdir(), 'svega-architecture-sources-test-')));
  t.after(() => rm(repo, { recursive: true, force: true }));
  assert.notEqual(tryExecGitSyncInProcess(repo, ['init', '-q', '-b', 'main', `--object-format=${format}`], isolatedGitEnv), undefined);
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
      allowEmpty: true,
      authorName: 't',
      authorEmail: 't@example.invalid',
    }));
  assert.ok(sha !== undefined);
  return sha;
}

const readArch = (repo: string, commit: string) =>
  withAmbientEnv(isolatedGitEnv, () => readArchitectureSources(repo, commit));

async function sourcesOf(repo: string, commit: string): Promise<Record<string, string>> {
  return Object.fromEntries(await readArch(repo, commit));
}

async function dirtyState(repo: string, paths: readonly string[]): Promise<string[]> {
  const head = withAmbientEnv(isolatedGitEnv, () => tryResolveLooseHeadSync(repo));
  assert.ok(head !== undefined);
  return [
    head,
    (await readFile(join(repo, '.git', 'index'))).toString('base64'),
    ...await Promise.all(paths.map((path) => readFile(join(repo, path), 'utf8'))),
  ];
}

test('reads every committed source, including duplicate, UTF-8 and empty contents', async (t) => {
  const repo = await repository(t);
  const sources = {
    'src/first.ts': 'export const same = 1;\n',
    'src/second.ts': 'export const same = 1;\n',
    'src/utf8 é.ts': 'export const greeting = "héllo 日本語 🚀";\r\n',
    'src/empty.ts': '',
    'src/unterminated.js': 'export default 1;',
  };
  for (const [path, body] of Object.entries(sources)) await write(repo, path, body);
  await write(repo, 'README.md', 'docs\n');
  await write(repo, 'data.json', '{}\n');
  const commit = commitAll(repo);

  assert.deepEqual(await sourcesOf(repo, commit), sources);
});

test('reads each requested revision and leaves a dirty tree unchanged', async (t) => {
  const repo = await repository(t);
  await write(repo, 'edited.ts', 'first\n');
  await write(repo, 'removed.ts', 'removed\n');
  const first = commitAll(repo);
  await write(repo, 'edited.ts', 'second\n');
  await rm(join(repo, 'removed.ts'));
  await write(repo, 'added.ts', 'added\n');
  const second = commitAll(repo);
  await write(repo, 'edited.ts', 'unstaged\n');
  await write(repo, 'staged.ts', 'staged\n');
  assert.notEqual(tryExecGitSyncInProcess(repo, ['add', 'staged.ts'], isolatedGitEnv), undefined);
  await rm(join(repo, 'added.ts'));
  await write(repo, 'untracked.ts', 'untracked\n');
  const dirtyPaths = ['edited.ts', 'staged.ts', 'untracked.ts'];
  const before = await dirtyState(repo, dirtyPaths);

  assert.deepEqual(await sourcesOf(repo, first), { 'edited.ts': 'first\n', 'removed.ts': 'removed\n' });
  assert.deepEqual(await sourcesOf(repo, second), { 'added.ts': 'added\n', 'edited.ts': 'second\n' });
  assert.deepEqual(await dirtyState(repo, dirtyPaths), before);
});

test('returns an empty map for a commit without sources', async (t) => {
  const repo = await repository(t);
  const empty = commitAll(repo);
  await write(repo, 'README.md', 'docs\n');
  const documented = commitAll(repo);
  await write(repo, 'untracked.ts', 'untracked\n');

  assert.deepEqual(await readArch(repo, empty), new Map());
  assert.deepEqual(await readArch(repo, documented), new Map());
});

test('rejects anything but a full commit id of an existing object', async (t) => {
  const repo = await repository(t);
  await write(repo, 'a.ts', 'a\n');
  const commit = commitAll(repo);

  for (const invalid of ['', 'HEAD', commit.slice(0, 7), commit.toUpperCase(), `${commit}^{tree}`]) {
    await assert.rejects(readArch(repo, invalid), /Invalid commit id/, JSON.stringify(invalid));
  }
  await assert.rejects(readArch(repo, '0'.repeat(40)), Error);
});

for (const [format, length] of objectFormats) {
  test(`accepts only the whole commit id in a ${format} repository`, async (t) => {
    const repo = await repository(t, format);
    await write(repo, 'a.ts', 'a\n');
    const commit = commitAll(repo);

    assert.match(commit, new RegExp(`^[0-9a-f]{${length}}$`));
    assert.deepEqual(await sourcesOf(repo, commit), { 'a.ts': 'a\n' });
    if (length > 40) await assert.rejects(readArch(repo, commit.slice(0, 40)), /Invalid commit id/);
  });
}

for (const [format] of objectFormats) {
  test(`rejects full ids of trees, blobs and annotated tags in a ${format} repository`, async (t) => {
    const repo = await repository(t, format);
    await write(repo, 'a.ts', 'a\n');
    const commit = commitAll(repo);
    const tagBody = Buffer.from(`object ${commit}\ntype commit\ntag v1\ntagger t <t@example.invalid> 0 +0000\n\nrelease\n`, 'utf8');
    const tagOid = writeLooseObject(repo, Buffer.concat([Buffer.from(`tag ${tagBody.length}\0`, 'latin1'), tagBody]), format);
    writeFileSync(join(repo, '.git', 'refs', 'tags', 'v1'), `${tagOid}\n`);
    const ids = {
      tree: readCommitTreeOid(repo, commit),
      blob: createHash(format).update('blob 2\0a\n').digest('hex'),
      tag: tagOid,
    };

    for (const [type, id] of Object.entries(ids)) {
      assert.match(id, /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/);
      assert.equal(readLooseType(repo, id), type);
      await assert.rejects(readArch(repo, id), /Invalid commit id/, type);
    }
    assert.deepEqual(await sourcesOf(repo, commit), { 'a.ts': 'a\n' });
  });
}

test('keeps a read failure after the commit is verified', async (t) => {
  const repo = await repository(t);
  await write(repo, 'a.ts', 'a\n');
  const commit = commitAll(repo);
  const tree = readCommitTreeOid(repo, commit);
  await rm(join(repo, '.git', 'objects', tree.slice(0, 2), tree.slice(2)));

  await assert.rejects(readArch(repo, commit), (error: Error) => !/Invalid commit id/.test(error.message));
});
