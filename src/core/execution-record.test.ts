import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseExecutionRecord } from './execution-store.js';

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

function rejects(message: string, contents: readonly string[]): void {
  for (const content of contents) {
    assert.throws(() => parseExecutionRecord(content), { name: 'Error', message }, content);
  }
}

test('decodes one record with its charge and model unchanged', () => {
  for (const change of [
    {},
    { charge: { kind: 'estimated', usd: 0.1234567891 } },
    { charge: { kind: 'measured', usd: 0 } },
    { charge: { kind: 'missing', reason: '"usd": 1' } },
    { model: { missing: 'not reported' } },
    { source: 'a":"b\\": c\\', runId: '{"runId":1}' },
  ]) {
    const expected = { ...record, ...change };
    assert.deepEqual(parseExecutionRecord(JSON.stringify(expected)), expected);
  }
});

test('accepts whitespace and an escaped property name written once', () => {
  assert.deepEqual(parseExecutionRecord(` \r\n\t${JSON.stringify(record, null, '\t').replaceAll('":', '" \n :')}\n `), record);
  assert.deepEqual(parseExecutionRecord(changed('"usd"', '"\\u0075sd"')), record);
});

test('rejects a property name written twice at any depth', () => {
  rejects('Invalid execution cost', [
    changed('"runId":"run-1"', '"runId":"secret","runId":"run-1"'),
    changed('"runId":"run-1"', '"runId":"run-1","run\\u0049d":"run-1"'),
    changed('"observed":"model-a"', '"observed":"secret","observed":"model-a"'),
    changed('"harness":"claude"', '"harness":"claude","\\u0068arness":"claude"'),
    changed('"usd":0.25', '"usd":9,"usd":0.25'),
    changed('"usd":0.25', '"usd":9,"\\u0075sd" : 0.25'),
    changed('"model":{', '"model":{"missing":"secret"},"model":{'),
  ]);
});

test('rejects anything but exactly one valid record without echoing it', () => {
  rejects('Invalid execution cost', [
    '',
    'secret',
    valid.slice(0, -1),
    `${valid}${valid}`,
    `${valid}\n${valid}`,
    `${valid},`,
    changed('"usd":0.25}', '"usd":0.25,}'),
    changed('"usd":0.25}}', '"usd":0.25},}'),
    'null',
    '"secret"',
    '1',
    '{}',
    '[]',
    `[${valid}]`,
    `[${valid},${valid}]`,
    changed('"attempt":1', '"attempt":"1"'),
    changed('"durationMs":1500', '"durationMs":1.5'),
    changed('"usd":0.25', '"usd":"secret"'),
    changed('"usd":0.25', '"usd":-1'),
    changed('"model":{"observed":"model-a","harness":"claude"}', '"model":null'),
    changed('"runId":"run-1",', ''),
    changed('"runId"', '"__proto__":{},"runId"'),
  ]);
});
