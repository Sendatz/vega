import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import type { ExecutionCostMetrics, VerdictRecord } from '../types.js';
import { resolveCacheRoot } from './cache.js';
import {
  computeVerdictReceiptDigest, loadVerdictLedger, recordTaskVerdict, recordVerdict, saveVerdictLedger,
  signReceiptDigest,
} from './verdict-ledger.js';

type VerdictInput = Omit<VerdictRecord, 'recordedAt'>;
type TaskVerdictInput = VerdictInput & { readonly deltaFingerprint: string };

const head = 'a'.repeat(40);
const otherHead = 'e'.repeat(40);
const tree = 'b'.repeat(40);
const otherTree = 'c'.repeat(40);
const delta = `v2:${'1'.repeat(64)}`;
const otherDelta = `v2:${'2'.repeat(64)}`;
const context = { taskId: 'task-1', treeSha: tree };
const rejection = 'This change was already rejected. Modify the change and run checks again.';

async function fixture(t: TestContext) {
  const cache = resolveCacheRoot();
  await mkdir(cache, { recursive: true });
  const directory = await mkdtemp(join(cache, 'verdict-rejection-test-'));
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

test('rejects an approval for a legacy failed head without rewriting the ledger', async (t) => {
  const { ledger } = await fixture(t);
  const prior = await recordVerdict(ledger, verdictInput({ decision: 'fail', liveEvidence: [], summary: 'Observed broken output' }));
  const before = await readFile(ledger);

  await assertAlreadyRejected(recordTaskVerdict(ledger, taskVerdict(), context));

  assert.deepEqual(await readFile(ledger), before);
  assert.deepEqual(await loadVerdictLedger(ledger), [prior]);
});

test('rejects pass-notes through a nonempty v2 delta across numeric PR aliases', async (t) => {
  for (const [storedRef, incomingRef] of [['#42', '42'], ['42', '#42']] as const) {
    const { ledger } = await fixture(t);
    await recordVerdict(ledger, verdictInput({
      prRef: storedRef, decision: 'fail', liveEvidence: [], headSha: otherHead, deltaFingerprint: delta,
    }));

    await assertAlreadyRejected(recordTaskVerdict(
      ledger,
      taskVerdict({ prRef: incomingRef, decision: 'pass-notes', headSha: head }),
      context,
    ));
  }
});

test('rejects a PR approval linked to a failed work key', async (t) => {
  const { ledger } = await fixture(t);
  await recordVerdict(ledger, verdictInput({ prRef: 'work:task-1', decision: 'fail', liveEvidence: [] }));

  await assertAlreadyRejected(recordTaskVerdict(ledger, taskVerdict({ prRef: '42' }), context));
});

test('rejects through a stored tree identity after an amended head', async (t) => {
  const { ledger } = await fixture(t);
  const prior = {
    ...verdictInput({ decision: 'fail', liveEvidence: [], headSha: otherHead, deltaFingerprint: otherDelta }),
    recordedAt: '2026-10-01T12:00:00Z',
    treeSha: tree,
  };
  await saveVerdictLedger(ledger, [prior]);

  await assertAlreadyRejected(recordTaskVerdict(ledger, taskVerdict({ headSha: head }), context));
});

test('ignores failures for unrelated PRs and work keys', async (t) => {
  const { ledger } = await fixture(t);
  await recordVerdict(ledger, verdictInput({ prRef: '43', decision: 'fail', liveEvidence: [] }));
  await recordVerdict(ledger, verdictInput({ prRef: 'work:task-2', decision: 'fail', liveEvidence: [] }));

  const record = await recordTaskVerdict(ledger, taskVerdict(), context);

  assert.equal(record.decision, 'pass');
  assert.deepEqual((await loadVerdictLedger(ledger)).map(({ prRef }) => prRef).sort(), ['42', '43', 'work:task-2']);
});

test('allows a revised change with the same patch ID and does not match reviewer or summary text', async (t) => {
  const { ledger } = await fixture(t);
  await recordVerdict(ledger, verdictInput({
    decision: 'fail', liveEvidence: [], headSha: otherHead, deltaFingerprint: otherDelta,
    summary: 'Observed expected output', verifierId: 'verifier', patchId: 'patch',
  }));

  const record = await recordTaskVerdict(ledger, taskVerdict(), context);

  assert.equal(record.decision, 'pass');
  assert.equal(record.patchId, 'patch');
});

test('does not treat an empty delta sentinel or a previous pass as rejection identity', async (t) => {
  const emptyDeltaLedger = await fixture(t);
  await recordVerdict(emptyDeltaLedger.ledger, verdictInput({
    decision: 'fail', liveEvidence: [], headSha: otherHead, deltaFingerprint: 'empty',
  }));
  const empty = await recordTaskVerdict(
    emptyDeltaLedger.ledger,
    taskVerdict({ deltaFingerprint: 'empty' }),
    { taskId: context.taskId, treeSha: otherTree },
  );
  assert.equal(empty.decision, 'pass');

  const passingLedger = await fixture(t);
  await recordVerdict(passingLedger.ledger, taskVerdict());
  const replacement = await recordTaskVerdict(passingLedger.ledger, taskVerdict(), context);
  assert.equal(replacement.decision, 'pass');
});

test('allows repeated failure records for the same rejected change', async (t) => {
  const { ledger } = await fixture(t);
  const failure = taskVerdict({ decision: 'fail', liveEvidence: [], summary: 'Still broken' });
  const first = await recordTaskVerdict(ledger, failure, context);
  const second = await recordTaskVerdict(ledger, failure, context);

  assert.equal(first.decision, 'fail');
  assert.equal(second.decision, 'fail');
  assert.deepEqual(await loadVerdictLedger(ledger), [second]);
});

test('validates task rejection identity fields before writing', async (t) => {
  const cases: readonly (readonly [Partial<TaskVerdictInput>, typeof context])[] = [
    [{ headSha: 'not-a-sha' }, context],
    [{ headSha: '0'.repeat(40) }, context],
    [{ deltaFingerprint: 'delta' }, context],
    [{ deltaFingerprint: `v2:${'1'.repeat(63)}` }, context],
    [{}, { taskId: context.taskId, treeSha: '0'.repeat(40) }],
    [{}, { taskId: context.taskId, treeSha: 'b'.repeat(64) }],
  ];
  for (const [overrides, inputContext] of cases) {
    const { ledger } = await fixture(t);
    await assert.rejects(recordTaskVerdict(ledger, taskVerdict(overrides), inputContext), TypeError);
    assert.deepEqual(await loadVerdictLedger(ledger), []);
  }
});

const loosened = [{ kind: 'deleted-test', file: 'lib.test.ts', detail: 'Deleted test file' }] satisfies VerdictInput['gateLoosening'];

test('retains verifier evidence countersign metrics attempts and receipt behavior', async (t) => {
  const { ledger } = await fixture(t);
  const signingKey = 'fixture-secret';
  const authPolicy = {
    signingKey, authorizedVerifiers: ['verifier'], authorizedRoots: ['root'], requireSignedReceipts: true,
  };
  await assert.rejects(recordTaskVerdict(ledger, taskVerdict({ ownerId: ' verifier ' }), context, authPolicy), /independent verifier/i);
  await assert.rejects(recordTaskVerdict(ledger, taskVerdict({ liveEvidence: [] }), context, authPolicy), /live evidence/i);
  await assert.rejects(recordTaskVerdict(ledger, taskVerdict({ verifierId: 'outsider' }), context, authPolicy), /authorized verifier/i);

  const firstInput = taskVerdict({
    decision: 'fail', liveEvidence: [], headSha: otherHead, deltaFingerprint: otherDelta, runId: 'run-a',
    metrics: { attempts: 1, durationMs: 100, model: 'A', estimatedCostUsd: 0.1 },
  });
  const first = await recordTaskVerdict(ledger, firstInput, context, authPolicy);
  const secondInput = taskVerdict({
    gateLoosening: loosened,
    countersign: {
      signedBy: 'root', signedAt: '2026-10-01T12:00:00Z', reason: 'Reviewed test replacement',
      verifierProofRef: 'evidence/root.json', patchId: 'patch',
    },
    runId: 'run-b',
    metrics: { attempts: 1, durationMs: 200, model: 'B', estimatedCostUsd: 0.25 },
  });
  const second = await recordTaskVerdict(ledger, secondInput, context, authPolicy);

  assert.equal(second.receiptDigest, computeVerdictReceiptDigest(secondInput));
  const receiptDigest = second.receiptDigest;
  assert.ok(receiptDigest !== undefined);
  assert.equal(second.signature, signReceiptDigest(receiptDigest, signingKey));
  assert.equal(second.countersign?.signedBy, 'root');
  assert.equal(second.countersign?.prRef, second.prRef);
  assert.equal(second.countersign?.deltaFingerprint, second.deltaFingerprint);
  assert.match(second.countersign?.receiptDigest ?? '', /^[a-f0-9]{64}$/);
  assert.match(second.countersign?.signature ?? '', /^[a-f0-9]{64}$/);
  assert.deepEqual(second.attemptsHistory?.map((attempt: ExecutionCostMetrics) => ({ runId: attempt.runId, decision: attempt.decision })), [
    { runId: 'run-a', decision: 'fail' },
    { runId: 'run-b', decision: 'pass' },
  ]);
  assert.equal(first.decision, 'fail');
  assert.equal('treeSha' in second, false);
  assert.equal('taskId' in second, false);
  assert.deepEqual(await loadVerdictLedger(ledger), [second]);
});
