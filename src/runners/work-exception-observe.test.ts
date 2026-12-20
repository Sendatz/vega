import assert from 'node:assert/strict';
import { join } from 'node:path';
import test, { after } from 'node:test';
import { exceptionTargetId } from '../core/task-exception-target.js';
import { exceptionSummary } from '../core/task-exception-text.js';
import { recordVerdict } from '../core/verdict-ledger.js';
import { appendTaskException } from '../core/work-exception.js';
import type { ExceptionReceipt, ExceptionTarget, WorkItem } from '../types.js';
import {
  approval, assertInvalidated, auth, CREATED, createScenarioLoader, MISMATCH, RAN,
  SIGNED, type Reviewed,
} from './work-exception.test.fixture.js';

const { scenario, cleanup } = createScenarioLoader();
after(cleanup);

function otherReceipt(receipt: ExceptionReceipt | undefined, target: ExceptionTarget): ExceptionReceipt {
  assert.ok(receipt);
  const item: WorkItem = {
    id: target.taskId, title: 'Sibling', ownerId: 'ana', kind: 'change', stage: 'in-progress',
    binding: { ownership: 'vega', worktreeRoot: '/repo', branch: 'topic', baseRef: 'main', baseSha: target.baseSha },
    rebases: 0, failedVerdicts: 0, reproAttempts: 0, createdAt: CREATED, updatedAt: RAN,
    lastGate: { headSha: target.headSha, failing: ['policy'], exceptionTarget: target, ranAt: RAN },
    history: [{ at: RAN, from: 'in-progress', to: 'in-progress', cause: 'gate' }],
  };
  const other = appendTaskException(item, exceptionTargetId(target), { ...approval, reason: 'Other.' }, auth, SIGNED)
    .history.at(-1)?.exception;
  assert.ok(other);
  return other;
}

test('a valid review that disagrees on the exception is invalid', async (t) => {
  const { ledger, reviewed, record, receipt, target, another } = await scenario(t);
  assert.ok(receipt);
  const changed = otherReceipt(receipt, target);
  const sibling = otherReceipt(receipt, { ...target, taskId: 'task-2' });
  const summaryOf = (entry: ExceptionReceipt) => `tsc:pass, ${exceptionSummary(entry)}, test:unit:pass`;
  await assertInvalidated(reviewed, await another({ exception: changed, gateSummary: summaryOf(changed) }), MISMATCH, 'changed');
  const { exception: _exception, ...regular } = record;
  const plain = { ...regular, gateSummary: 'tsc:pass, policy:pass, test:unit:pass' };
  const { receiptDigest: _digest, recordedAt: _at, ...plainInput } = plain;
  const replaced = await recordVerdict(join(ledger, 'regular.json'), plainInput, auth);
  await assertInvalidated(reviewed, replaced, MISMATCH, 'regular verdict on the same head');
  await assertInvalidated(reviewed, undefined, MISMATCH, 'no ledger record');
  const gated = (gate: Reviewed['gate']): Reviewed => ({ ...reviewed, gate });
  const { exception: _gate, ...bare } = reviewed.gate;
  await assertInvalidated(gated(bare), record, MISMATCH, 'gate lacks the exception');
  await assertInvalidated(gated({ ...reviewed.gate, summary: 'tsc:pass' }), record, MISMATCH, 'gate summary lacks entry');
  await assertInvalidated(
    gated({ ...reviewed.gate, summary: summaryOf(changed) }), record, MISMATCH, 'gate summary names another receipt',
  );
  await assertInvalidated(
    gated({ ...reviewed.gate, exception: sibling, summary: summaryOf(sibling) }),
    { ...record, exception: sibling, gateSummary: summaryOf(sibling) }, MISMATCH, 'receipt of another task',
  );
});
