import assert from 'node:assert/strict';
import test from 'node:test';
import { parseWorkSplitSpecs } from './work-split-plan.js';

test('parses valid split child specs and normalizes expectedResult and identity fields', () => {
  const specs = parseWorkSplitSpecs(JSON.stringify([
    {
      title: '  Add pure aggregator  ',
      expectedResult: '  aggregates rows deterministically  ',
      kind: 'change',
      owner: '  builder-a ',
      harness: 'claude',
      model: 'claude-sonnet-5-6',
      branch: 'svega/part-1',
      base: 'HEAD',
    },
    {
      title: 'Wire HTTP endpoint',
      contract: 'GET /api/v2/items returns 200 JSON',
      kind: 'bug',
      worktree: '/tmp/wt-part-2',
    },
  ]));

  assert.deepEqual(specs, [
    {
      title: 'Add pure aggregator',
      contract: 'aggregates rows deterministically',
      kind: 'change',
      ownerId: 'builder-a',
      harness: 'claude',
      model: 'claude-sonnet-5-6',
      branch: 'svega/part-1',
      base: 'HEAD',
    },
    {
      title: 'Wire HTTP endpoint',
      contract: 'GET /api/v2/items returns 200 JSON',
      kind: 'bug',
      worktree: '/tmp/wt-part-2',
    },
  ]);
});

test('rejects malformed, undersized, duplicate, or conflicting split child specs', () => {
  const validA = { title: 'Part A', expectedResult: 'A passes' };
  const validB = { title: 'Part B', expectedResult: 'B passes' };

  for (const [raw, pattern] of [
    ['   ', /at least 2 child specs/],
    ['{bad', /valid JSON/],
    ['[{"title":"A","title":"B","expectedResult":"ok"},{"title":"C","expectedResult":"ok"}]', /unique keys/],
    [JSON.stringify([validA]), /at least 2 child contracts/],
    [JSON.stringify([validA, null]), /must be an object/],
    [JSON.stringify([validA, { ...validB, extra: true }]), /unsupported field "extra"/],
    [JSON.stringify([{ title: '  ', expectedResult: 'ok' }, validB]), /"title" must be a non-empty string/],
    [JSON.stringify([{ title: 'Part A' }, validB]), /non-empty "expectedResult"/],
    [JSON.stringify([{ title: 'Part A', expectedResult: 'one', contract: 'two' }, validB]), /conflicting/],
    [JSON.stringify([{ ...validA, kind: 'chore' }, validB]), /"change" or "bug"/],
    [JSON.stringify([{ ...validA, harness: 'claude' }, validB]), /--harness|--model|model/i],
    [JSON.stringify([{ ...validA, model: 'sonnet' }, validB]), /model/i],
    [JSON.stringify([{ ...validA, branch: 'svega/dup' }, { ...validB, branch: 'svega/dup' }]), /distinct branches/],
    [JSON.stringify([{ ...validA, worktree: '/tmp/dup' }, { ...validB, worktree: '/tmp/dup' }]), /distinct worktrees/],
  ] as const) {
    assert.throws(() => parseWorkSplitSpecs(raw), pattern);
  }
});
