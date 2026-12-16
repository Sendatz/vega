import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import type { RejectedChange, VerdictRecord } from '../types.js';
import { resolveCacheRoot } from './cache.js';
import {
  hasRejectedTaskChange, loadVerdictLedger, recordTaskVerdict, type RejectionScope,
} from './verdict-ledger.js';

type VerdictInput = Omit<VerdictRecord, 'recordedAt' | 'rejectionHistory'>;
type TaskVerdictInput = VerdictInput & { readonly deltaFingerprint: string };

const head = 'a'.repeat(40);
const otherHead = 'e'.repeat(40);
const changedHead = 'f'.repeat(40);
const tree = 'b'.repeat(40);
const otherTree = 'c'.repeat(40);
const changedTree = 'd'.repeat(40);
const delta = `v2:${'1'.repeat(64)}`;
const otherDelta = `v2:${'2'.repeat(64)}`;
const changedDelta = `v2:${'3'.repeat(64)}`;
const context = { taskId: 'task-1', treeSha: tree };
const rejection = 'This change was already rejected. Modify the change and run checks again.';
const rejectedA = { headSha: head, treeSha: tree, deltaFingerprint: delta } satisfies RejectedChange;
const rejectedB = { headSha: otherHead, treeSha: otherTree, deltaFingerprint: otherDelta } satisfies RejectedChange;
const changedCandidate = { headSha: changedHead, treeSha: changedTree, deltaFingerprint: changedDelta } satisfies RejectedChange;

async function fixture(t: TestContext) {
  const cache = resolveCacheRoot();
  await mkdir(cache, { recursive: true });
  const directory = await mkdtemp(join(cache, 'verdict-reuse-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return { ledger: join(directory, 'evidence', 'verdicts.json') };
}

function verdictInput(overrides: Partial<VerdictInput> = {}): VerdictInput {
  return {
    prRef: '42', headSha: head, baseSha: 'base', patchId: 'patch', ownerId: 'owner',
    verifierId: 'verifier', decision: 'pass', summary: 'Observed expected output',
    liveEvidence: ['evidence/receipt.json'], gateSummary: 'All checks passed', gateLoosening: [],
    ...overrides,
  };
}

function taskVerdict(overrides: Partial<TaskVerdictInput> = {}): TaskVerdictInput {
  return { ...verdictInput(), deltaFingerprint: delta, ...overrides };
}

async function assertAlreadyRejected(promise: Promise<VerdictRecord>): Promise<void> {
  await assert.rejects(promise, (error: unknown) => {
    assert.ok(error instanceof Error);
    assert.equal(error.message, rejection);
    return true;
  });
}

test('lookup denies linked PR and work aliases in both directions and agrees with the writer', async (t) => {
  const cases: readonly {
    readonly storedRef: string;
    readonly incomingRef: string;
    readonly taskId: string;
    readonly linkedPr?: number;
  }[] = [
    { storedRef: '#42', incomingRef: 'work:task-1', taskId: 'task-1', linkedPr: 42 },
    { storedRef: 'work:task-1', incomingRef: '#42', taskId: 'task-1', linkedPr: 42 },
    { storedRef: 'work:task-1', incomingRef: 'work:w1', taskId: 'w1' },
    { storedRef: 'work:w1', incomingRef: 'work:task-1', taskId: 'task-1' },
  ];
  for (const { storedRef, incomingRef, taskId, linkedPr } of cases) {
    const { ledger } = await fixture(t);
    await recordTaskVerdict(
      ledger,
      taskVerdict({ prRef: storedRef, decision: 'fail', liveEvidence: [] }),
      context,
    );
    const records = await loadVerdictLedger(ledger);
    const linked = linkedPr === undefined ? {} : { linkedPr };
    const scope: RejectionScope = { candidate: rejectedA, taskId, ...linked };

    assert.equal(hasRejectedTaskChange(records, incomingRef, scope), true);
    await assertAlreadyRejected(recordTaskVerdict(
      ledger,
      taskVerdict({ prRef: incomingRef }),
      { taskId, treeSha: tree, ...linked },
    ));
  }
});

test('lookup reads retained failure history without mutation or cost effects and agrees on admission', async (t) => {
  const { ledger } = await fixture(t);
  await recordTaskVerdict(
    ledger,
    taskVerdict({
      prRef: 'work:task-1', decision: 'fail', liveEvidence: [], runId: 'run-a',
      metrics: { attempts: 1, durationMs: 100, model: 'model-a', estimatedCostUsd: 0.1 },
    }),
    context,
  );
  const intervening = await recordTaskVerdict(
    ledger,
    taskVerdict({
      prRef: 'work:task-1', decision: 'fail', liveEvidence: [], headSha: otherHead, deltaFingerprint: otherDelta,
      runId: 'run-b', metrics: { attempts: 1, durationMs: 200, model: 'model-b', estimatedCostUsd: 0.2 },
    }),
    { taskId: 'task-1', treeSha: otherTree },
  );
  assert.deepEqual(intervening.rejectionHistory, [rejectedA, rejectedB]);

  const records = await loadVerdictLedger(ledger);
  const unchanged = structuredClone(records);
  const costs = records.map(({ metrics, attemptsHistory }) => ({ metrics, attemptsHistory }));
  const scope: RejectionScope = { candidate: rejectedA, taskId: 'task-1' };
  const otherTaskScope: RejectionScope = { candidate: rejectedA, taskId: 'task-2' };

  assert.equal(hasRejectedTaskChange(records, 'work:task-1', scope), true);
  assert.equal(hasRejectedTaskChange(records, 'work:task-2', otherTaskScope), false);
  assert.deepEqual(records, unchanged);
  assert.deepEqual(records.map(({ metrics, attemptsHistory }) => ({ metrics, attemptsHistory })), costs);

  await assertAlreadyRejected(recordTaskVerdict(ledger, taskVerdict({ prRef: 'work:task-1' }), context));

  const unrelated = await recordTaskVerdict(
    ledger,
    taskVerdict({ prRef: 'work:task-2' }),
    { taskId: 'task-2', treeSha: tree },
  );
  assert.equal(unrelated.decision, 'pass');

  const changedScope: RejectionScope = { candidate: changedCandidate, taskId: 'task-1' };
  const current = await loadVerdictLedger(ledger);
  assert.equal(hasRejectedTaskChange(current, 'work:task-1', changedScope), false);
  const changed = await recordTaskVerdict(
    ledger,
    taskVerdict({ prRef: 'work:task-1', headSha: changedHead, deltaFingerprint: changedDelta }),
    { taskId: 'task-1', treeSha: changedTree },
  );
  assert.equal(changed.decision, 'pass');
});
