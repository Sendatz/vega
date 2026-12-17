import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { parseExecutionRecord, readExecutionCosts, recordExecutionCost } from './execution-store.js';
import { parseObservationJson, parseUniqueObservationJson } from './observation-json.js';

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

const valid = JSON.stringify(record);

function changed(from: string, to: string): string {
  const content = valid.replace(from, to);
  assert.notEqual(content, valid);
  return content;
}

const rounded = [
  ['"usd":0.25', '"usd":1.00000000000000001'],
  ['"usd":0.25', '"usd":1e-999'],
  ['"usd":0.25', '"usd":0.1000000000000000055511151231257827'],
  ['"attempt":1', '"attempt":1.00000000000000001'],
  ['"attempt":1', '"attempt":1e-999'],
  ['"durationMs":1500', '"durationMs":1500.00000000000000001'],
] as const;

async function scratch(context: TestContext): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'svega precision 精度 '));
  context.after(() => rm(dir, { recursive: true, force: true }));
  return join(dir, 'executions.json');
}

test('classifies inexact numbers, duplicate members and bad syntax without echoing input', () => {
  for (const [problem, contents] of [
    ['number', ['1.00000000000000001', '1e-999', '[{"a":1e400}]', '{"a":1e-999,"a":0}']],
    ['duplicate', [
      '{"a":1,"a":1}', '{"a":1,"\\u0061":2}', '{"o":{"secret":1,"secret":2}}', '[[{"a":{},"a":[]}]]',
      '{"__proto__":1,"__proto__":2}', '{"a":{"b":1},"a":2}',
    ]],
    ['syntax', ['', 'secret', '{"a":1,"a":2', '[1.00000000000000001,]']],
  ] as const) {
    for (const raw of contents) assert.deepEqual(parseUniqueObservationJson(raw), { ok: false, problem }, raw);
  }
});

test('returns the value of exact JSON with unique members', () => {
  for (const raw of [
    '0', '0.1', '1.50', '1e2', '"1e-999"', '{"a":"\\"a\\":1","b":{"a":1},"c":[{"a":1},{"a":1}]}',
    '{"a\\"":1,"a":"x\\":"}', '{"__proto__":1}',
  ]) {
    assert.deepEqual(parseUniqueObservationJson(raw), { ok: true, value: JSON.parse(raw) as unknown }, raw);
  }
});

test('leaves repeated members acceptable to parseObservationJson', () => {
  assert.deepEqual(parseObservationJson('{"a":1,"a":2}'), { ok: true, value: { a: 2 } });
});

test('rejects a record whose measurement would be rounded', () => {
  for (const [from, to] of rounded) {
    assert.throws(() => parseExecutionRecord(changed(from, to)), { message: 'Invalid execution cost' }, to);
  }
});

test('rejects a persisted rounded measurement and keeps the file', async (context) => {
  const file = await scratch(context);
  for (const [from, to] of rounded) {
    const content = `[${changed(from, to)}]`;
    await writeFile(file, content);
    await assert.rejects(readExecutionCosts(file), { message: 'Invalid execution cost store' }, to);
    await assert.rejects(recordExecutionCost(file, { ...record, executionId: 'exec-2' }), {
      message: 'Invalid execution cost store',
    }, to);
    assert.equal(await readFile(file, 'utf8'), content);
  }
});

test('keeps exactly representable measurements usable', async (context) => {
  const file = await scratch(context);
  for (const [written, usd] of [['0', 0], ['0.1', 0.1], ['1.50', 1.5], ['1e2', 100]] as const) {
    const content = changed('"usd":0.25', `"usd":${written}`);
    const expected = { ...record, charge: { kind: 'measured', usd } };
    assert.deepEqual(parseExecutionRecord(content), expected);
    await writeFile(file, `[${content}]`);
    assert.deepEqual(await readExecutionCosts(file), [expected]);
    assert.equal(await recordExecutionCost(file, expected), 'unchanged');
  }
  const quoted = { ...record, source: '"usd":1.00000000000000001', runId: 'a\\"1e-999' };
  assert.deepEqual(parseExecutionRecord(JSON.stringify(quoted)), quoted);
});
