import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { readExecutionCosts, recordExecutionCost } from './execution-store.js';

function row(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    runId: 'run-1',
    jobId: 'job-1',
    attempt: 1,
    phase: 'implementation',
    executionId: 'exec-1',
    source: 'harness',
    durationMs: 1500,
    model: { observed: 'model-a', harness: 'claude' },
    charge: { kind: 'measured', usd: 0.25 },
    ...overrides,
  };
}

async function scratch(context: TestContext): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'svega execution 保存 '));
  context.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function rejectsStore(file: string, content: string): Promise<void> {
  await writeFile(file, content);
  const hidesContent = (error: unknown) => error instanceof Error && !error.message.includes('secret');
  await assert.rejects(readExecutionCosts(file), hidesContent);
  await assert.rejects(recordExecutionCost(file, row()), hidesContent);
  assert.equal(await readFile(file, 'utf8'), content);
}

test('creates a nested store and reads a missing one as empty', async (context) => {
  const file = join(await scratch(context), 'a', 'b', 'executions.json');
  assert.deepEqual(await readExecutionCosts(file), []);
  assert.equal(await recordExecutionCost(file, row()), 'recorded');
  assert.deepEqual(await readExecutionCosts(file), [row()]);
});

test('leaves an identical replay byte-stable regardless of property order', async (context) => {
  const file = join(await scratch(context), 'executions.json');
  await recordExecutionCost(file, row());
  const before = await readFile(file, 'utf8');
  const reordered = Object.fromEntries(Object.entries(row({
    model: { harness: 'claude', observed: 'model-a' },
    charge: { usd: 0.25, kind: 'measured' },
  })).reverse());
  assert.equal(await recordExecutionCost(file, reordered), 'unchanged');
  assert.equal(await readFile(file, 'utf8'), before);
});

test('rejects any changed data for a recorded identity and keeps the file', async (context) => {
  const file = join(await scratch(context), 'executions.json');
  await recordExecutionCost(file, row());
  const before = await readFile(file, 'utf8');
  for (const change of [
    { source: 'secret' },
    { durationMs: 1501 },
    { model: { observed: 'model-a', harness: 'codex' } },
    { model: { observed: 'model-b', harness: 'claude' } },
    { charge: { kind: 'measured', usd: 0.5 } },
    { charge: { kind: 'estimated', usd: 0.25 } },
  ]) {
    await assert.rejects(recordExecutionCost(file, row(change)), {
      message: 'Execution cost conflicts with a recorded observation',
    });
  }
  assert.equal(await readFile(file, 'utf8'), before);
});

test('adds one row for each distinct identity without delimiter collisions', async (context) => {
  const file = join(await scratch(context), 'executions.json');
  const rows = [
    row(),
    row({ phase: 'review' }),
    row({ executionId: 'exec-2' }),
    row({ attempt: 2 }),
    row({ runId: 'a:b', jobId: 'c' }),
    row({ runId: 'a', jobId: 'b:c' }),
    row({ runId: 'a","b', jobId: 'c' }),
    row({ runId: 'a', jobId: 'b","c' }),
  ];
  for (const each of rows) assert.equal(await recordExecutionCost(file, each), 'recorded');
  assert.deepEqual(await readExecutionCosts(file), rows);
});

test('keeps every simultaneous independent write', async (context) => {
  const file = join(await scratch(context), 'executions.json');
  const rows = ['exec-1', 'exec-2', 'exec-3'].map((executionId) => row({ executionId }));
  const results = await Promise.all([...rows].reverse().map((each) => recordExecutionCost(file, each)));
  assert.deepEqual(results, ['recorded', 'recorded', 'recorded']);
  assert.equal((await readExecutionCosts(file)).length, 3);
});

test('records simultaneous identical writes once', async (context) => {
  const file = join(await scratch(context), 'executions.json');
  const results = await Promise.all([row(), row(), row()].map((each) => recordExecutionCost(file, each)));
  assert.deepEqual(results.sort(), ['recorded', 'unchanged', 'unchanged']);
  assert.deepEqual(await readExecutionCosts(file), [row()]);
});

test('lets exactly one of simultaneous conflicting writes win', async (context) => {
  const file = join(await scratch(context), 'executions.json');
  const results = await Promise.allSettled([1, 2, 3].map((usd) =>
    recordExecutionCost(file, row({ charge: { kind: 'measured', usd } }))));
  assert.deepEqual(results.map((result) => result.status).sort(), ['fulfilled', 'rejected', 'rejected']);
  assert.equal((await readExecutionCosts(file)).length, 1);
});

test('validates input before touching the filesystem', async (context) => {
  const dir = await scratch(context);
  const file = join(dir, 'nested', 'executions.json');
  await assert.rejects(recordExecutionCost(file, row({ attempt: 'secret' })), { message: 'Invalid execution cost' });
  assert.deepEqual(await readdir(dir), []);
});

test('never ignores or overwrites a malformed store', async (context) => {
  const file = join(await scratch(context), 'executions.json');
  const valid = JSON.stringify(row());
  for (const content of [
    '',
    '  \n',
    'secret',
    '[secret',
    '{}',
    'null',
    valid,
    '[null]',
    '[{"runId":"secret"}]',
    `[${valid},{}]`,
    `[${valid},${valid}]`,
    `[${valid},${JSON.stringify(row({ source: 'secret' }))}]`,
    `[{"runId":"secret",${valid.slice(1)}]`,
    `[${valid.replace('"usd":0.25', '"usd":9,"usd":0.25')}]`,
    `[${valid.replace('"usd":0.25', '"usd":9,"\\u0075sd":0.25')}]`,
  ]) {
    await rejectsStore(file, content);
  }
});

test('reads colons, quotes and backslashes inside values as data', async (context) => {
  const file = join(await scratch(context), 'executions.json');
  const tricky = row({ source: 'a":"b\\": c\\', charge: { kind: 'missing', reason: '"usd": 1' } });
  await recordExecutionCost(file, tricky);
  assert.equal(await recordExecutionCost(file, tricky), 'unchanged');
});

test('fails on an unreadable store instead of treating it as empty', async (context) => {
  const file = join(await scratch(context), 'executions.json');
  await mkdir(file);
  await assert.rejects(readExecutionCosts(file), { code: 'EISDIR' });
});

test('releases the lock after a failure', async (context) => {
  const dir = await scratch(context);
  const file = join(dir, 'executions.json');
  await writeFile(file, 'broken');
  await assert.rejects(recordExecutionCost(file, row()));
  assert.deepEqual(await readdir(dir), ['executions.json']);
  await rm(file);
  assert.equal(await recordExecutionCost(file, row()), 'recorded');
  await assert.rejects(recordExecutionCost(file, row({ source: 'other' })));
  assert.deepEqual(await readdir(dir), ['executions.json']);
});
