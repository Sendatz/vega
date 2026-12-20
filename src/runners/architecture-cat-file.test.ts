import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { deflateSync } from 'node:zlib';
import { tryExecGitSyncInProcess } from '../core/git.js';
import { readArchitectureBatch } from './architecture-cat-file.js';

const gitEnv = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_ATTR_NOSYSTEM: '1' };

function git(cwd: string, ...args: string[]): string {
  const fast = tryExecGitSyncInProcess(cwd, args, gitEnv);
  if (fast !== undefined) return fast.trim();
  return execFileSync('git', args, { cwd, env: gitEnv, encoding: 'utf8' }).trim();
}

async function tempDir(t: TestContext): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'svega-cat-file-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function repository(t: TestContext, format: 'sha1' | 'sha256' = 'sha1'): Promise<string> {
  const dir = await tempDir(t);
  git(dir, 'init', '-q', `--object-format=${format}`);
  return dir;
}

function writeBlob(repo: string, content: Buffer, format: 'sha1' | 'sha256' = 'sha1'): string {
  const payload = Buffer.concat([Buffer.from(`blob ${content.length}\0`, 'latin1'), content]);
  const oid = createHash(format).update(payload).digest('hex');
  const dir = join(repo, '.git', 'objects', oid.slice(0, 2));
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, oid.slice(2)), deflateSync(payload));
  return oid;
}

function record(object: string, content: Buffer): Buffer {
  return Buffer.concat([Buffer.from(`${object} blob ${content.length}\n`), content, Buffer.from('\n')]);
}

async function assertBytes(repo: string, objects: readonly string[], expected: Buffer): Promise<void> {
  const actual = await readArchitectureBatch(repo, objects);
  assert.ok(actual.equals(expected), `expected ${expected.length} exact bytes, got ${actual.length}`);
}

const contents: readonly (readonly [string, Buffer])[] = [
  ['UTF-8', Buffer.from('héllo 日本語 🚀')],
  ['empty', Buffer.alloc(0)],
  ['multiline', Buffer.from('a\r\nb\n\nc\n')],
  ['binary', Buffer.from(Array.from({ length: 256 }, (_, byte) => byte))],
  ['larger than a pipe buffer', Buffer.alloc(1 << 20, 0xff)],
];

for (const [name, content] of contents) {
  test(`returns the exact batch bytes of the ${name} blob`, async (t) => {
    const repo = await repository(t);
    const object = writeBlob(repo, content);
    await assertBytes(repo, [object], record(object, content));
  });
}

test('returns records in request order, including repeats', async (t) => {
  const repo = await repository(t);
  const first = Buffer.from('first\n');
  const second = Buffer.from([0, 10, 0]);
  const a = writeBlob(repo, first);
  const b = writeBlob(repo, second);
  await assertBytes(repo, [b, a, b], Buffer.concat([record(b, second), record(a, first), record(b, second)]));
});

test('reads 64 character object IDs from a SHA-256 repository', async (t) => {
  const repo = await repository(t, 'sha256');
  const content = Buffer.from('sha256\n');
  const object = writeBlob(repo, content, 'sha256');
  assert.equal(object.length, 64);
  await assertBytes(repo, [object], record(object, content));
});

test('returns an empty buffer for an empty list', async (t) => {
  const missing = join(await tempDir(t), 'missing');
  assert.deepEqual(await readArchitectureBatch(missing, []), Buffer.alloc(0));
});

test('rejects anything but full lowercase object IDs before launching Git', async (t) => {
  const missing = join(await tempDir(t), 'missing');
  const valid = 'a'.repeat(40);
  const invalid = [
    '', 'HEAD', 'a'.repeat(7), 'a'.repeat(39), 'a'.repeat(41), 'a'.repeat(63), 'a'.repeat(65),
    'A'.repeat(40), 'g'.repeat(40), ` ${valid}`, `${valid}\n`, `${valid}\n${valid}`,
  ];
  for (const object of invalid) {
    await assert.rejects(readArchitectureBatch(missing, [valid, object]), /Invalid git object ID/, JSON.stringify(object));
  }
});

test('rejects holes in the object list before launching Git', async (t) => {
  const missing = join(await tempDir(t), 'missing');
  const leading = new Array<string>(2);
  leading[1] = 'HEAD';
  const trailing = ['a'.repeat(40)];
  trailing.length = 2;
  for (const objects of [leading, trailing]) {
    await assert.rejects(readArchitectureBatch(missing, objects), /Invalid git object ID/);
  }
});

test('sends Git the object IDs it validated, reading each entry once', async (t) => {
  const repo = await repository(t);
  const content = Buffer.from('validated\n');
  const object = writeBlob(repo, content);
  const objects = [object];
  let reads = 0;
  Object.defineProperty(objects, 0, { get: () => (reads++ === 0 ? object : 'HEAD') });
  await assertBytes(repo, objects, record(object, content));
});

test('rejects when Git cannot be launched', async (t) => {
  const missing = join(await tempDir(t), 'missing');
  await assert.rejects(readArchitectureBatch(missing, ['a'.repeat(40)]), { code: 'ENOENT' });
});

test('rejects with Git stderr outside a repository, even when stdin breaks', async (t) => {
  const dir = await tempDir(t);
  const objects = Array.from({ length: 100_000 }, () => 'a'.repeat(40));
  await assert.rejects(readArchitectureBatch(dir, objects), /git cat-file failed: .*not a git repository/s);
});
