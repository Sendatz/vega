import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { resolveCacheRoot } from './cache.js';
import {
  applyGate,
  applyVerdict,
  createWork,
  decodeWorkStore,
  defaultWorkStorePath,
  loadWorkStore,
  reconcile,
  scopeTargetForReview,
  updateWorkStore,
  withScopeReview,
} from './work.js';
import { makeScopeDecision, scopeTargetKey } from './scope-decision.js';
import type { ScopeDecision } from './scope-decision.js';
import type { WorkEvent, WorkItem, WorkObservation } from '../types.js';

const NOW = '2026-01-01T00:00:00.000Z';
const BASE_SHA = 'a'.repeat(40);
const HEAD_SHA = 'b'.repeat(40);

const OBSERVED: WorkObservation = {
  worktreeExists: true,
  branchHeadSha: HEAD_SHA,
  clean: true,
  remote: { available: false, reason: 'offline' },
};

function scratchRoot(): string {
  const cacheRoot = resolveCacheRoot();
  mkdirSync(cacheRoot, { recursive: true });
  return mkdtempSync(join(cacheRoot, 'svega attribution ü '));
}

function building(identity: { readonly model?: string; readonly harness?: string }): WorkItem {
  const created = createWork({
    title: 'Add flag',
    kind: 'change',
    ownerId: 'ana',
    ...identity,
    binding: { ownership: 'vega', worktreeRoot: '/work/w1', branch: 'svega/w1', baseRef: 'refs/heads/main', baseSha: BASE_SHA },
  }, 'task-1', NOW);
  return reconcile(created, OBSERVED, NOW).item;
}

function checked(item: WorkItem): WorkItem {
  return applyGate(item, {
    passed: true,
    proof: {
      headSha: HEAD_SHA,
      treeSha: 'c'.repeat(40),
      baseSha: BASE_SHA,
      policyHash: 'd'.repeat(64),
      summary: 'tsc:pass',
      checks: [{ tool: 'tsc', status: 'pass' }],
      ranAt: NOW,
    },
  }, NOW);
}

function fail(item: WorkItem): WorkItem {
  return applyVerdict(checked(item), { decision: 'fail', verifierId: 'ben', summary: 'broken' }, NOW);
}

function pass(item: WorkItem, decision: 'pass' | 'pass-notes'): WorkItem {
  return applyVerdict(checked(item), {
    decision, prRef: 'work:task-1', verifierId: 'ben', headSha: HEAD_SHA, patchId: 'e'.repeat(40), recordedAt: NOW,
  }, NOW);
}

function failedCheck(item: WorkItem): WorkItem {
  return applyGate(item, {
    passed: false,
    failure: { headSha: HEAD_SHA, failing: ['tsc: 1 blocking finding'], ranAt: NOW },
    reason: 'tsc failed',
  }, NOW);
}

function verdicts(item: WorkItem): WorkEvent[] {
  return item.history.filter((event) => event.cause === 'verdict');
}

function gates(item: WorkItem): WorkEvent[] {
  return item.history.filter((event) => event.cause === 'gate');
}

function unattributable(item: WorkItem): WorkEvent[] {
  return item.history.filter((event) => event.cause !== 'verdict' && event.cause !== 'gate' && 'implementation' in event);
}

async function roundTrip(storePath: string, item: WorkItem): Promise<WorkItem> {
  await updateWorkStore(storePath, (store) => ({ store: { ...store, nextSeq: 2, items: [item] }, result: undefined }));
  const [loaded] = (await loadWorkStore(storePath)).items;
  assert.ok(loaded);
  return loaded;
}

test('each verdict keeps the implementer declared at that attempt across save and load', async () => {
  const root = scratchRoot();
  try {
    const storePath = defaultWorkStorePath(root);
    const first = await roundTrip(storePath, fail(building({ model: 'claude-sonnet-5-5', harness: 'claude' })));
    const firstEvents = structuredClone(verdicts(first));
    assert.deepEqual(firstEvents.map((event) => event.implementation), [
      { kind: 'declared', model: 'claude-sonnet-5-5', harness: 'claude' },
    ]);

    const second = await roundTrip(storePath, fail({ ...first, model: 'gpt-5.5', harness: 'codex' }));
    const third = await roundTrip(storePath, fail({ ...second, model: 'claude-opus-5-5' }));

    assert.equal(third.stage, 'stopped');
    assert.deepEqual(verdicts(third).map((event) => event.implementation), [
      { kind: 'declared', model: 'claude-sonnet-5-5', harness: 'claude' },
      { kind: 'declared', model: 'gpt-5.5', harness: 'codex' },
      { kind: 'declared', model: 'claude-opus-5-5', harness: 'codex' },
    ]);
    assert.deepEqual(verdicts(third).slice(0, 1), firstEvents);
    assert.deepEqual(gates(third).map((event) => event.implementation), [
      { kind: 'declared', model: 'claude-sonnet-5-5', harness: 'claude' },
      { kind: 'declared', model: 'gpt-5.5', harness: 'codex' },
      { kind: 'declared', model: 'claude-opus-5-5', harness: 'codex' },
    ]);
    assert.deepEqual(unattributable(third), []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('failed checks keep their implementer across a model change, save and load', async () => {
  const root = scratchRoot();
  try {
    const storePath = defaultWorkStorePath(root);
    const failed = await roundTrip(storePath, failedCheck(building({ model: 'claude-sonnet-5-5', harness: 'claude' })));
    const failedHistory = structuredClone(failed.history);
    assert.deepEqual(gates(failed).map((event) => event.implementation), [
      { kind: 'declared', model: 'claude-sonnet-5-5', harness: 'claude' },
    ]);

    const passed = await roundTrip(storePath, checked({ ...failed, model: 'gpt-5.5', harness: 'codex' }));
    const rechecked = await roundTrip(storePath, checked({ ...passed, model: 'claude-opus-5-5' }));
    const regressed = await roundTrip(storePath, failedCheck({ ...rechecked, model: 'claude-sonnet-5-5' }));
    const reviewed = await roundTrip(storePath, pass({ ...regressed, model: 'gpt-5.5' }, 'pass'));

    assert.deepEqual(gates(reviewed).map((event) => [event.from, event.to, event.implementation]), [
      ['in-progress', 'in-progress', { kind: 'declared', model: 'claude-sonnet-5-5', harness: 'claude' }],
      ['in-progress', 'checks-passed', { kind: 'declared', model: 'gpt-5.5', harness: 'codex' }],
      ['checks-passed', 'checks-passed', { kind: 'declared', model: 'claude-opus-5-5', harness: 'codex' }],
      ['checks-passed', 'in-progress', { kind: 'declared', model: 'claude-sonnet-5-5', harness: 'codex' }],
      ['in-progress', 'checks-passed', { kind: 'declared', model: 'gpt-5.5', harness: 'codex' }],
    ]);
    assert.deepEqual(verdicts(reviewed).map((event) => event.implementation), [
      { kind: 'declared', model: 'gpt-5.5', harness: 'codex' },
    ]);
    assert.deepEqual(reviewed.history.slice(0, failedHistory.length), failedHistory);
    assert.deepEqual(unattributable(reviewed), []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('passed and failed checks record missing and legacy alias declarations without echoing them', () => {
  for (const run of [checked, failedCheck]) {
    assert.deepEqual(gates(run(building({}))).at(-1)?.implementation, { kind: 'missing' });
    assert.deepEqual(gates(run({ ...building({}), model: 'sonnet' })).at(-1)?.implementation, { kind: 'ambiguous' });
  }
});

test('passing verdicts record the declaration without echoing a legacy alias', () => {
  const cases = [
    { identity: { model: 'claude-sonnet-5-5' }, expected: { kind: 'declared', model: 'claude-sonnet-5-5' } },
    { identity: {}, expected: { kind: 'missing' } },
  ];
  for (const decision of ['pass', 'pass-notes'] as const) {
    for (const { identity, expected } of cases) {
      assert.deepEqual(verdicts(pass(building(identity), decision)).at(-1)?.implementation, expected);
    }
    const aliased = pass({ ...building({}), model: 'sonnet' }, decision);
    assert.deepEqual(verdicts(aliased).at(-1)?.implementation, { kind: 'ambiguous' });
  }
});

test('a verdict leaves prior events untouched and each snapshot is independent', () => {
  const first = fail(building({ model: 'claude-sonnet-5-5' }));
  const before = structuredClone(first.history);
  const second = fail(first);
  assert.deepEqual(first.history, before);
  const [one, two] = verdicts(second);
  assert.deepEqual(one?.implementation, two?.implementation);
  assert.notStrictEqual(one?.implementation, two?.implementation);
});

test('stored history accepts legacy rows and rejects malformed or misplaced snapshots', () => {
  const item = fail(building({ model: 'claude-sonnet-5-5' }));
  const decodes = (cause: WorkEvent['cause'], extra: object): boolean => {
    const history = item.history.map((event) => {
      if (event.cause !== cause) return event;
      const { implementation: _removed, ...legacy } = event;
      return { ...legacy, ...extra };
    });
    const stored: unknown = JSON.parse(JSON.stringify({ version: 1, updatedAt: NOW, nextSeq: 2, items: [{ ...item, history }] }));
    return decodeWorkStore(stored) !== undefined;
  };

  for (const cause of ['verdict', 'gate'] as const) {
    assert.equal(decodes(cause, {}), true, cause);
    for (const kind of ['missing', 'ambiguous']) {
      assert.equal(decodes(cause, { implementation: { kind } }), true, `${cause} ${kind}`);
    }
  }
  const malformed: unknown[] = [
    null,
    'claude-sonnet-5-5',
    {},
    { kind: 'declared' },
    { kind: 'declared', model: 'sonnet' },
    { kind: 'declared', model: 5 },
    { kind: 'declared', model: 'claude-sonnet-5-5', harness: 'nope' },
    { kind: 'missing', model: 'claude-sonnet-5-5' },
  ];
  for (const implementation of malformed) {
    for (const cause of ['verdict', 'gate'] as const) {
      assert.equal(decodes(cause, { implementation }), false, `${cause} ${JSON.stringify(implementation)}`);
    }
  }
  for (const cause of ['add', 'repro', 'land', 'stop', 'observed'] as const) {
    assert.equal(decodes('add', { cause }), true, cause);
    assert.equal(decodes('add', { cause, implementation: { kind: 'missing' } }), false, cause);
  }
});

function oversized(item: WorkItem): WorkItem {
  const gate = checked(item);
  assert.equal(gate.stage, 'checks-passed');
  if (gate.stage !== 'checks-passed') throw new Error('Expected checks-passed item');
  const record = { baseSha: BASE_SHA, headSha: HEAD_SHA, policyHash: 'd'.repeat(64), maxDiffLines: 10, changedLineCount: 11 };
  return applyGate(item, { passed: true, proof: withScopeReview(gate.gate, record) }, NOW);
}

function scoped(item: WorkItem, action: ScopeDecision['decision']): ScopeDecision {
  const target = scopeTargetForReview(item);
  assert.ok(target);
  return makeScopeDecision(target, scopeTargetKey(target), 'ben', action, 'reviewed scope');
}

test('scope decisions and implementer snapshots coexist across save and load', async () => {
  const root = scratchRoot();
  try {
    const storePath = defaultWorkStorePath(root);
    const split = (item: WorkItem): { readonly item: WorkItem; readonly decision: ScopeDecision } => {
      const gate = oversized(item);
      const decision = scoped(gate, 'split');
      return {
        item: applyVerdict(gate, { decision: 'fail', verifierId: 'ben', summary: 'split it', scopeDecision: decision }, NOW),
        decision,
      };
    };
    const sonnet = { kind: 'declared', model: 'claude-sonnet-5-5', harness: 'claude' } as const;
    const gpt = { kind: 'declared', model: 'gpt-5.5', harness: 'codex' } as const;
    const opus = { kind: 'declared', model: 'claude-opus-5-5', harness: 'codex' } as const;
    const start = (): WorkItem => building({ model: 'claude-sonnet-5-5', harness: 'claude' });
    const handOff = async (item: WorkItem, model: string, harness = item.harness): Promise<WorkItem> => {
      const loaded = await roundTrip(storePath, item);
      return { ...loaded, model, ...(harness === undefined ? {} : { harness }) };
    };

    const onFirst = split(start());
    const firstSplit = await roundTrip(storePath, onFirst.item);

    const onSecond = split(await handOff(fail(start()), 'gpt-5.5', 'codex'));
    const secondSplit = await roundTrip(storePath, onSecond.item);

    const failedTwice = fail(await handOff(fail(start()), 'gpt-5.5', 'codex'));
    const onThird = split(await handOff(failedTwice, 'claude-opus-5-5'));
    const stopped = await roundTrip(storePath, onThird.item);

    const receipts = [
      { item: firstSplit, decision: onFirst.decision, stage: 'in-progress', implementations: [sonnet] },
      { item: secondSplit, decision: onSecond.decision, stage: 'in-progress', implementations: [sonnet, gpt] },
      { item: stopped, decision: onThird.decision, stage: 'stopped', implementations: [sonnet, gpt, opus] },
    ];
    for (const { item, decision, stage, implementations } of receipts) {
      const events = verdicts(item);
      const ordinary = implementations.slice(1).map(() => undefined);
      assert.equal(item.stage, stage);
      assert.equal(item.failedVerdicts, implementations.length);
      assert.deepEqual(events.map((event) => event.to), [...ordinary.map(() => 'in-progress'), stage]);
      assert.deepEqual(events.map((event) => event.implementation), implementations);
      assert.deepEqual(events.map((event) => event.scopeDecision), [...ordinary, decision]);
      assert.equal(decision.verifierId, 'ben');
      assert.equal(decision.decision, 'split');
      assert.equal(decision.reason, 'reviewed scope');
    }
    assert.equal(stopped.stage === 'stopped' ? stopped.stop.reason : undefined, 'retry-limit-reached');

    const gate = oversized(building({ model: 'claude-sonnet-5-5' }));
    const approval = scoped(gate, 'approve');
    const approved = await roundTrip(storePath, applyVerdict(gate, {
      decision: 'pass', prRef: 'work:task-1', verifierId: 'ben', headSha: HEAD_SHA, patchId: 'e'.repeat(40), recordedAt: NOW,
      scopeDecision: approval,
    }, NOW));
    const [verdict] = verdicts(approved);
    assert.deepEqual(verdict?.scopeDecision, approval);
    assert.deepEqual(verdict?.implementation, { kind: 'declared', model: 'claude-sonnet-5-5' });

    const decodes = (item: WorkItem, change: (event: WorkEvent) => object): boolean => {
      const history = item.history.map((event) => event.scopeDecision === undefined ? event : { ...event, ...change(event) });
      const stored: unknown = JSON.parse(JSON.stringify({ version: 1, updatedAt: NOW, nextSeq: 2, items: [{ ...item, history }] }));
      return decodeWorkStore(stored) !== undefined;
    };
    for (const item of [approved, firstSplit, secondSplit, stopped]) {
      assert.equal(decodes(item, () => ({})), true);
      assert.equal(decodes(item, () => ({ implementation: { kind: 'declared', model: 'sonnet' } })), false);
      assert.equal(decodes(item, (event) => ({
        scopeDecision: { ...event.scopeDecision, target: { ...event.scopeDecision?.target, taskId: 'task-99' } },
      })), false);
      assert.equal(decodes(item, (event) => ({ scopeDecision: { ...event.scopeDecision, verifierId: 'ana' } })), false);
      assert.equal(decodes(item, (event) => ({ scopeDecision: { ...event.scopeDecision, reason: ' ' } })), false);
    }
    assert.equal(decodes(approved, (event) => ({ scopeDecision: { ...event.scopeDecision, decision: 'split' } })), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
