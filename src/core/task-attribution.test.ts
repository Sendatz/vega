import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isTaskAttribution, snapshotTaskIdentity, type TaskAttribution } from './task-attribution.js';

type Input = Parameters<typeof snapshotTaskIdentity>[0];

const MODEL = 'claude-sonnet-5-5';
const missing: TaskAttribution = { kind: 'missing' };
const ambiguous: TaskAttribution = { kind: 'ambiguous' };

const raw = (json: string): Input => JSON.parse(json) as Input;

const snapshots: readonly (readonly [string, Input, TaskAttribution])[] = [
  ['model only', { model: MODEL }, { kind: 'declared', model: MODEL }],
  ['explicit pair', { model: MODEL, harness: 'claude' }, { kind: 'declared', model: MODEL, harness: 'claude' }],
  ['unpaired vendors are recorded as declared', { model: MODEL, harness: 'codex' }, { kind: 'declared', model: MODEL, harness: 'codex' }],
  ['both absent', {}, missing],
  ['alias model', { model: 'sonnet' }, ambiguous],
  ['alias model with harness', { model: 'opus', harness: 'claude' }, ambiguous],
  ['empty model', { model: '' }, ambiguous],
  ['null model', raw('{"model":null}'), ambiguous],
  ['mistyped model', raw('{"model":42}'), ambiguous],
  ['harness without model', { harness: 'claude' }, ambiguous],
  ['unknown harness', { model: MODEL, harness: 'hermes' }, ambiguous],
  ['empty harness', { model: MODEL, harness: '' }, ambiguous],
  ['null harness', raw(`{"model":"${MODEL}","harness":null}`), ambiguous],
  ['inherited pair', Object.create({ model: MODEL, harness: 'claude' }) as Input, missing],
  ['own model with inherited harness', Object.assign(Object.create({ harness: 'claude' }) as Input, { model: MODEL }), { kind: 'declared', model: MODEL }],
];

test('snapshotTaskIdentity records only what the task declares', () => {
  for (const [name, input, expected] of snapshots) {
    const result = snapshotTaskIdentity(input);
    assert.deepStrictEqual(result, expected, name);
    assert.equal(isTaskAttribution(result), true, name);
    assert.equal(isTaskAttribution(JSON.parse(JSON.stringify(result))), true, name);
  }
});

test('isTaskAttribution rejects anything but the exact persisted shapes', () => {
  const rejected: readonly (readonly [string, unknown])[] = [
    ['undefined', undefined],
    ['null', null],
    ['string', 'missing'],
    ['array', Object.assign([], { kind: 'missing' })],
    ['empty object', {}],
    ['unknown kind', { kind: 'specified', model: MODEL }],
    ['declared without model', { kind: 'declared' }],
    ['declared with only harness', { kind: 'declared', harness: 'claude' }],
    ['alias model', { kind: 'declared', model: 'sonnet' }],
    ['mistyped model', { kind: 'declared', model: 42 }],
    ['unknown harness', { kind: 'declared', model: MODEL, harness: 'hermes' }],
    ['undefined harness', { kind: 'declared', model: MODEL, harness: undefined }],
    ['extra key', { kind: 'declared', model: MODEL, effort: 'high' }],
    ['prototype key', JSON.parse('{"kind":"missing","__proto__":{}}')],
    ['symbol key', { kind: 'missing', [Symbol('extra')]: 1 }],
    ['missing with model', { kind: 'missing', model: MODEL }],
    ['missing with undefined model', { kind: 'missing', model: undefined }],
    ['ambiguous with model', { kind: 'ambiguous', model: 'sonnet' }],
    ['ambiguous with harness', { kind: 'ambiguous', harness: 'claude' }],
    ['inherited shape', Object.create({ kind: 'missing' })],
    ['inherited model', Object.assign(Object.create({ model: MODEL }) as object, { kind: 'declared' })],
    ['inherited harness', Object.assign(Object.create({ harness: 'claude' }) as object, { kind: 'declared', model: MODEL })],
  ];
  for (const [name, value] of rejected) assert.equal(isTaskAttribution(value), false, name);
});

test('a retry snapshot leaves the earlier attempt and the raw record intact', () => {
  const record = { model: MODEL, harness: 'claude', effort: 'high' };
  const first = snapshotTaskIdentity(record);
  const repeat = snapshotTaskIdentity(record);
  assert.notStrictEqual(repeat, first);
  assert.deepStrictEqual(record, { model: MODEL, harness: 'claude', effort: 'high' });

  record.harness = 'codex';
  const otherHarness = snapshotTaskIdentity(record);
  record.model = 'gpt-6.2-sol';
  const otherModel = snapshotTaskIdentity(record);

  assert.deepStrictEqual(first, { kind: 'declared', model: MODEL, harness: 'claude' });
  assert.deepStrictEqual(otherHarness, { kind: 'declared', model: MODEL, harness: 'codex' });
  assert.deepStrictEqual(otherModel, { kind: 'declared', model: 'gpt-6.2-sol', harness: 'codex' });
  assert.notStrictEqual(snapshotTaskIdentity({}), snapshotTaskIdentity({}));
});
