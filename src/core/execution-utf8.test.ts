import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { readExecutionCosts, recordExecutionCost } from './execution-store.js';
import { readObservationFile } from './observation-file.js';

const record = {
  runId: 'run-1',
  jobId: 'job-1',
  attempt: 1,
  phase: 'implementation',
  executionId: 'exec-1',
  source: 'secret',
  durationMs: 1500,
  model: { observed: 'model-a', harness: 'claude' },
  charge: { kind: 'measured', usd: 0.25 },
};

const malformed = [
  ['lone continuation', [0x80]],
  ['other lone continuation', [0x81]],
  ['overlong slash', [0xc0, 0xaf]],
  ['overlong three bytes', [0xe0, 0x80, 0xaf]],
  ['truncated two bytes', [0xc3]],
  ['truncated four bytes', [0xf0, 0x9f, 0x98]],
  ['encoded surrogate', [0xed, 0xa0, 0x80]],
  ['above U+10FFFF', [0xf4, 0x90, 0x80, 0x80]],
  ['invalid lead', [0xff]],
] as const;

async function scratch(context: TestContext): Promise<{ dir: string; path: string }> {
  const dir = await mkdtemp(join(tmpdir(), 'svega utf8 符号 '));
  context.after(() => rm(dir, { recursive: true, force: true }));
  return { dir, path: join(dir, 'executions.json') };
}

function storeWithRunIdBytes(bytes: readonly number[]): Buffer {
  const [head, tail] = JSON.stringify([{ ...record, runId: 'run-@' }]).split('@');
  assert.ok(head !== undefined && tail !== undefined);
  return Buffer.concat([Buffer.from(head), Buffer.from(bytes), Buffer.from(tail)]);
}

async function refusesUntouched(dir: string, path: string, stored: Buffer, expected: { message: string }): Promise<void> {
  await writeFile(path, stored);
  await assert.rejects(readExecutionCosts(path), expected);
  for (const runId of ['run-�', 'run-2']) {
    await assert.rejects(recordExecutionCost(path, { ...record, runId }), expected);
  }
  assert.deepEqual(await readFile(path), stored);
  assert.deepEqual(await readdir(dir), ['executions.json']);
}

test('refuses to read or append to a store with malformed UTF-8', async (context) => {
  const { dir, path } = await scratch(context);
  for (const [name, bytes] of malformed) {
    await context.test(name, () => refusesUntouched(dir, path, storeWithRunIdBytes(bytes), { message: 'Invalid observation file' }));
  }
});

test('leaves a byte order mark for store validation to reject', async (context) => {
  const { dir, path } = await scratch(context);
  const stored = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(JSON.stringify([record]))]);
  await refusesUntouched(dir, path, stored, { message: 'Invalid execution cost store' });
});

test('keeps well-formed multibyte and literal replacement identifiers distinct', async (context) => {
  const { path } = await scratch(context);
  const runIds = ['run-é', 'run-実行', 'run-😀', 'run-�'];
  for (const runId of runIds) assert.equal(await recordExecutionCost(path, { ...record, runId }), 'recorded');
  for (const runId of runIds) assert.equal(await recordExecutionCost(path, { ...record, runId }), 'unchanged');
  assert.deepEqual((await readExecutionCosts(path)).map((row) => row.runId), runIds);
});

test('treats a missing store as empty and keeps other filesystem errors', async (context) => {
  const { dir, path } = await scratch(context);
  assert.deepEqual(await readExecutionCosts(path), []);
  await assert.rejects(readExecutionCosts(dir), { code: 'EISDIR' });
});

test('reads stored bytes strictly and keeps the byte order mark', async (context) => {
  const { dir, path } = await scratch(context);
  await assert.rejects(readObservationFile(path), { code: 'ENOENT' });
  await assert.rejects(readObservationFile(dir), { code: 'EISDIR' });
  await writeFile(path, '\uFEFFé実😀\uFFFD');
  assert.equal(await readObservationFile(path), '\uFEFFé実😀\uFFFD');
  await writeFile(path, Buffer.from([0x80]));
  await assert.rejects(readObservationFile(path), (error: unknown) => {
    assert.ok(error instanceof Error);
    assert.equal(error.message, 'Invalid observation file');
    assert.equal(error.cause, undefined);
    return true;
  });
});
