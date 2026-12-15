import assert from 'node:assert/strict';
import test from 'node:test';
import { requiredPolicy } from './required-policy.js';

const sha = 'a'.repeat(40);
const status = (contexts: readonly string[], checks: unknown = contexts.map((context) => ({ context, app_id: null }))) => ({ contexts, checks });
const branch = (required: unknown) => ({ name: 'main', commit: { sha }, protection: { required_status_checks: required } });
const rules = (entries: readonly unknown[]) => ({ type: 'required_status_checks', parameters: { required_status_checks: entries } });
const good = branch(status(['A'], [{ context: 'A', app_id: 4 }]));
const none = branch(status([]));

test('combine branch and all pages of active rules in first occurrence order', () => {
  const pages = [[{ type: 'deletion' }, rules([{ context: 'B', integration_id: 7 }])],
    [rules([{ context: 'A', integration_id: 4 }, { context: ' a ' }, { context: 'constructor' }])]];
  const copy = structuredClone({ good, pages });
  assert.deepEqual(requiredPolicy(good, pages, 'main', sha), {
    requiredChecks: { kind: 'names', names: ['A', 'B', ' a ', 'constructor'] },
    sources: [{ name: 'A', appId: 4 }, { name: 'B', appId: 7 }],
  });
  assert.deepEqual({ good, pages }, copy);
});

test('no required checks needs a complete answer from both sources', () => {
  for (const required of [status([]), { contexts: [] }, { checks: [] }]) {
    assert.deepEqual(requiredPolicy(branch(required), [[]], 'main', sha),
      { requiredChecks: { kind: 'none' }, sources: [] });
  }
  assert.deepEqual(requiredPolicy(none, [[rules([{ context: 'B' }])]], 'main', sha),
    { requiredChecks: { kind: 'names', names: ['B'] }, sources: [] });
});

test('a later binding to one specific app is preserved', () => {
  const required = branch(status(['B', 'A'], [{ context: 'A', app_id: -1 }, { context: 'B', app_id: null }]));
  const active = [[rules([{ context: 'A', integration_id: 8 }, { context: 'B', integration_id: null }])]];
  assert.deepEqual(requiredPolicy(required, active, 'main', sha), {
    requiredChecks: { kind: 'names', names: ['B', 'A'] }, sources: [{ name: 'A', appId: 8 }],
  });
});

function held(b: unknown, pages: unknown) {
  const policy = requiredPolicy(b, pages, 'main', sha);
  assert.equal(policy.requiredChecks.kind, 'unreadable');
  if (policy.requiredChecks.kind === 'unreadable') assert.ok(policy.requiredChecks.reason.trim());
  assert.deepEqual(policy.sources, []);
}

test('no inference of an empty list from missing or malformed protection', () => {
  for (const invalid of [undefined, null, {}, [], 'bad', { contexts: null }, { contexts: [' '] }, { contexts: [7] },
    { checks: [null] }, { checks: null, contexts: [] }, status(['A'], []), status([], [{ context: 'X' }])]) {
    held(branch(invalid), [[]]);
  }
  for (const b of [undefined, {}, { ...good, protection: null }, { ...good, name: 'MAIN' }, { ...good, commit: {} },
    { ...good, commit: { sha: sha.toUpperCase() } }]) held(b, [[]]);
});

test('incomplete rule pages, conflicting apps and unresolved workflow requirements hold', () => {
  for (const pages of [undefined, null, [], {}, [null], [[], {}], [[null]], [[{}]], [[{ type: '' }]], [[{ type: 'workflows' }]],
    [[{ type: 'required_status_checks' }]], [[rules([{}])]], [[rules([{ context: '' }])]],
    [[rules([{ context: 'A', integration_id: 5 }])]], [[rules([{ context: 'B' }])], [null]]]) held(good, pages);
  for (const id of [0, -2, 1.5, '4', Number.NaN, Number.MAX_SAFE_INTEGER + 1]) {
    held(branch({ checks: [{ context: 'A', app_id: id }] }), [[]]);
    held(none, [[rules([{ context: 'A', integration_id: id }])]]);
  }
});
