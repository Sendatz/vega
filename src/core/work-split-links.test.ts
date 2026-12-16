import assert from 'node:assert/strict';
import test from 'node:test';
import { makeScopeDecision, scopeTargetKey, type ScopeDecision, type ScopeTarget } from './scope-decision.js';
import type { WorkBinding, WorkItem } from '../types.js';
import { validSplitLinks, type SplitFields } from './work-split-links.js';

const binding: WorkBinding = {
  ownership: 'vega',
  worktreeRoot: '/tmp/work-split',
  branch: 'svega/work-split',
  baseRef: 'refs/heads/main',
  baseSha: 'a'.repeat(40),
};
const hash = 'b'.repeat(64);
const timestamp = '2026-12-15T00:00:00.000Z';

function active(id: string, ownerId = 'owner'): Extract<WorkItem, { stage: 'in-progress' }> {
  return {
    id,
    title: id,
    ownerId,
    binding,
    rebases: 0,
    failedVerdicts: 0,
    reproAttempts: 0,
    createdAt: timestamp,
    updatedAt: timestamp,
    history: [],
    stage: 'in-progress',
    kind: 'change',
  };
}

function stopped(id: string, ownerId = 'owner'): Extract<WorkItem, { stage: 'stopped' }> {
  const item = active(id, ownerId);
  return {
    ...item,
    stage: 'stopped',
    stoppedFrom: 'in-progress',
    stop: { reason: 'high-risk', note: 'split review', at: timestamp },
  };
}

function target(id: string, ownerId: string, headSha: string): ScopeTarget {
  return {
    taskId: id,
    ownerId,
    baseSha: 'c'.repeat(40),
    headSha,
    policyHash: 'policy',
    maxDiffLines: 10,
    changedLineCount: 11,
    ranAt: timestamp,
  };
}

function splitDecision(item: WorkItem, headSha: string) {
  const scope = target(item.id, item.ownerId, headSha);
  return makeScopeDecision(scope, scopeTargetKey(scope), 'independent-reviewer', 'split', 'split the work');
}

function linked(item: WorkItem, fields: SplitFields): WorkItem & SplitFields {
  return { ...item, ...fields };
}

function raw(item: WorkItem, field: 'splitFrom' | 'splitInto', value: unknown): WorkItem & SplitFields {
  return { ...item, [field]: value } as unknown as WorkItem & SplitFields;
}

function jsonRoundTrip(value: unknown): unknown {
  return JSON.parse(JSON.stringify(value)) as unknown;
}

function required<T>(value: T | undefined): T {
  assert.ok(value);
  return value;
}

function splitInto(item: WorkItem & SplitFields) {
  assert.ok(item.splitInto);
  return item.splitInto;
}

function parentFamily(childIds: readonly string[] = ['child-a', 'child-b']) {
  const parent = stopped('parent');
  const headSha = 'd'.repeat(40);
  const parentWithLinks = linked(parent, {
    splitInto: { headSha, planHash: hash, childIds },
  });
  const children = childIds.map((id, position) => linked(active(id), {
    splitFrom: { parentId: parent.id, position, planHash: hash },
  }));
  return { parent: parentWithLinks, children, latest: (item: WorkItem) => item.id === parent.id ? splitDecision(item, headSha) : undefined };
}

test('ordinary and legacy items need no latest split decision', () => {
  const oldItem = jsonRoundTrip(active('old-item')) as WorkItem & SplitFields;
  assert.equal(validSplitLinks([oldItem], () => { throw new Error('ordinary items have no split decision'); }), true);
});

test('stopped split and reloaded children accept an ordered nested three-child family', () => {
  const root = parentFamily(['first', 'nested', 'third']);
  const nestedParent = linked(required(root.children[1]), {
    splitInto: { headSha: 'e'.repeat(40), planHash: hash, childIds: ['nested-a', 'nested-b'] },
  });
  const nestedChildren = ['nested-a', 'nested-b'].map((id, position) => linked(active(id), {
    splitFrom: { parentId: nestedParent.id, position, planHash: hash },
  }));
  const reloaded = jsonRoundTrip([
    required(root.children[0]), nestedParent, required(root.children[2]), ...nestedChildren,
  ]) as (WorkItem & SplitFields)[];
  const nestedLatest = (item: WorkItem) => item.id === root.parent.id
    ? root.latest(item)
    : item.id === nestedParent.id ? splitDecision(item, 'e'.repeat(40)) : undefined;
  assert.equal(validSplitLinks([root.parent, ...reloaded], nestedLatest), true);
});

test('rejects malformed split records and non-record values', () => {
  const { parent, children, latest } = parentFamily();
  assert.equal(validSplitLinks([parent, ...children], latest), true);
  const malformed: readonly unknown[] = [null, [], 'link', 4, { parentId: 'parent' },
    { parentId: 'parent', position: 0, planHash: hash, extra: true }];
  for (const value of malformed) {
    assert.equal(validSplitLinks([parent, raw(required(children[0]), 'splitFrom', value), required(children[1])], latest), false);
  }
  for (const value of [null, [], 'link', 4, { headSha: 'head', planHash: hash },
    { headSha: 'head', planHash: hash, childIds: ['a', 'b'], extra: true }]) {
    assert.equal(validSplitLinks([raw(parent, 'splitInto', value), ...children], latest), false);
  }
});

test('rejects invalid split identifiers, hashes and positions', () => {
  const base = parentFamily();
  assert.equal(validSplitLinks([base.parent, ...base.children], base.latest), true);
  const cases: readonly { readonly parent: unknown; readonly child: unknown }[] = [
    { parent: { ...base.parent, splitInto: { ...splitInto(base.parent), childIds: [' ', 'child-b'] } }, child: base.children[0] },
    { parent: { ...base.parent, splitInto: { ...splitInto(base.parent), planHash: hash.toUpperCase() } }, child: base.children[0] },
    { parent: { ...base.parent, splitInto: { ...splitInto(base.parent), headSha: ' ' } }, child: base.children[0] },
    { parent: { ...base.parent, splitInto: { ...splitInto(base.parent), headSha: 'e'.repeat(40) } }, child: base.children[0] },
    { parent: base.parent, child: { ...required(base.children[0]), splitFrom: { parentId: ' ', position: 0, planHash: hash } } },
    { parent: base.parent, child: { ...required(base.children[0]), splitFrom: { parentId: 'parent', position: -1, planHash: hash } } },
    { parent: base.parent, child: { ...required(base.children[0]), splitFrom: { parentId: 'parent', position: Number.MAX_SAFE_INTEGER + 1, planHash: hash } } },
    { parent: base.parent, child: { ...required(base.children[0]), splitFrom: { parentId: 'parent', position: 0, planHash: 'c'.repeat(64) } } },
    { parent: { ...base.parent, splitInto: { ...splitInto(base.parent), childIds: ['child-a'] } }, child: base.children[0] },
    { parent: { ...base.parent, splitInto: { ...splitInto(base.parent), childIds: ['child-b', 'child-a'] } }, child: base.children[0] },
  ];
  for (const item of cases) {
    assert.equal(validSplitLinks([item.parent as WorkItem & SplitFields, item.child as WorkItem & SplitFields, required(base.children[1])], base.latest), false);
  }
  const uppercaseHashParent = linked(stopped('parent'), {
    splitInto: { headSha: 'd'.repeat(40), planHash: hash.toUpperCase(), childIds: ['child-a', 'child-b'] },
  });
  const uppercaseHashChildren = ['child-a', 'child-b'].map((id, position) => linked(active(id), {
    splitFrom: { parentId: uppercaseHashParent.id, position, planHash: hash.toUpperCase() },
  }));
  const uppercaseLatest = (item: WorkItem) => item.id === uppercaseHashParent.id ? splitDecision(item, 'd'.repeat(40)) : undefined;
  assert.equal(validSplitLinks([base.parent, ...base.children], base.latest), true);
  assert.equal(validSplitLinks([uppercaseHashParent, ...uppercaseHashChildren], uppercaseLatest), false);
  const sparseIds = ['child-a', 'child-b'];
  delete sparseIds[0];
  assert.equal(validSplitLinks([raw(base.parent, 'splitInto', { headSha: 'd'.repeat(40), planHash: hash, childIds: sparseIds }), ...base.children], base.latest), false);
});

test('requires an independent latest split decision for the exact parent target', () => {
  const family = parentFamily();
  const latest = family.latest(family.parent);
  assert.ok(latest);
  assert.equal(validSplitLinks([family.parent, ...family.children], family.latest), true);
  const wrongRole = { ...latest, verifierId: 'owner' } as unknown as ScopeDecision;
  const wrongTarget = makeScopeDecision(target('elsewhere', 'owner', 'd'.repeat(40)), scopeTargetKey(target('elsewhere', 'owner', 'd'.repeat(40))), 'reviewer', 'split', 'split');
  const wrongTaskId = { ...latest, target: { ...latest.target, taskId: 'elsewhere' } } as unknown as ScopeDecision;
  const wrongOwnerId = { ...latest, target: { ...latest.target, ownerId: 'elsewhere' } } as unknown as ScopeDecision;
  const wrongHeadSha = { ...latest, target: { ...latest.target, headSha: 'e'.repeat(40) } } as unknown as ScopeDecision;
  const approve = makeScopeDecision(target('parent', 'owner', 'd'.repeat(40)), scopeTargetKey(target('parent', 'owner', 'd'.repeat(40))), 'reviewer', 'approve', 'approve');
  for (const decision of [undefined, wrongRole, wrongTarget, wrongTaskId, wrongOwnerId, wrongHeadSha, approve]) {
    assert.equal(validSplitLinks([family.parent, ...family.children], () => decision), false);
  }
  assert.equal(validSplitLinks([family.parent, ...family.children], () => latest), true);
  const changedOwner = { ...family.parent, ownerId: 'other-owner' } as WorkItem & SplitFields;
  assert.equal(validSplitLinks([changedOwner, ...family.children], () => latest), false);
  const changedStage = { ...family.parent, stage: 'merged' } as unknown as WorkItem & SplitFields;
  assert.equal(validSplitLinks([changedStage, ...family.children], () => latest), false);
});

test('rejects missing children, orphan links, duplicate ids, repeated children and cycles', () => {
  const family = parentFamily();
  assert.equal(validSplitLinks([family.parent, ...family.children], family.latest), true);
  assert.equal(validSplitLinks([family.parent, required(family.children[0])], family.latest), false);
  assert.equal(validSplitLinks(family.children, family.latest), false);
  assert.equal(validSplitLinks([family.parent, ...family.children, required(family.children[0])], family.latest), false);
  const repeated = linked(family.parent, {
    splitInto: { headSha: 'd'.repeat(40), planHash: hash, childIds: ['child-a', 'child-a'] },
  });
  assert.equal(validSplitLinks([repeated, ...family.children], family.latest), false);
  const secondParent = linked(stopped('second-parent'), {
    splitInto: { headSha: 'e'.repeat(40), planHash: hash, childIds: ['child-a', 'elsewhere'] },
  });
  const multipleParentsLatest = (item: WorkItem) => item.id === family.parent.id
    ? family.latest(item)
    : item.id === secondParent.id ? splitDecision(item, 'e'.repeat(40)) : undefined;
  assert.equal(validSplitLinks([family.parent, secondParent, ...family.children], multipleParentsLatest), false);
  const self = linked(active('self'), { splitFrom: { parentId: 'self', position: 0, planHash: hash } });
  assert.equal(validSplitLinks([self], (item) => splitDecision(item, 'd'.repeat(40))), false);
  const a = linked(stopped('a'), { splitFrom: { parentId: 'b', position: 0, planHash: hash }, splitInto: { headSha: 'd'.repeat(40), planHash: hash, childIds: ['b', 'c'] } });
  const b = linked(stopped('b'), { splitFrom: { parentId: 'a', position: 0, planHash: hash }, splitInto: { headSha: 'e'.repeat(40), planHash: hash, childIds: ['a', 'd'] } });
  const c = linked(active('c'), { splitFrom: { parentId: 'a', position: 1, planHash: hash } });
  const d = linked(active('d'), { splitFrom: { parentId: 'b', position: 1, planHash: hash } });
  const latest = (item: WorkItem) => item.id === 'a'
    ? splitDecision(item, 'd'.repeat(40))
    : item.id === 'b' ? splitDecision(item, 'e'.repeat(40)) : undefined;
  assert.equal(validSplitLinks([a, b, c, d], latest), false);
});

test('rejects an extra splitInto key with otherwise matching links', () => {
  const family = parentFamily();
  assert.equal(validSplitLinks([family.parent, ...family.children], family.latest), true);
  const parentWithExtraKey = {
    ...family.parent,
    splitInto: { ...splitInto(family.parent), extra: true },
  } as unknown as WorkItem & SplitFields;
  assert.equal(validSplitLinks([parentWithExtraKey, ...family.children], family.latest), false);
});

test('rejects a one-child family after removing the second child and its backlink', () => {
  const family = parentFamily();
  assert.equal(validSplitLinks([family.parent, ...family.children], family.latest), true);
  const parentWithOneChild = linked(family.parent, {
    splitInto: { ...splitInto(family.parent), childIds: ['child-a'] },
  });
  assert.equal(validSplitLinks([parentWithOneChild, required(family.children[0])], family.latest), false);
});

test('rejects a backlink to an existing parent that omits the child', () => {
  const family = parentFamily();
  assert.equal(validSplitLinks([family.parent, ...family.children], family.latest), true);
  const omittedChild = linked(active('child-c'), {
    splitFrom: { parentId: family.parent.id, position: 0, planHash: hash },
  });
  assert.equal(validSplitLinks([family.parent, ...family.children, omittedChild], family.latest), false);
});
