import assert from 'node:assert/strict';
import test from 'node:test';
import type { ExceptionReceipt, ExceptionTarget } from '../types.js';
import { createTaskException } from './task-exception.js';
import { exceptionTargetId } from './task-exception-target.js';
import { exceptionFindingText, exceptionSummary, hasExceptionSummary } from './task-exception-text.js';

const target: ExceptionTarget = {
  taskId: 'task-759', ownerId: 'owner-a', baseSha: 'a'.repeat(40), headSha: 'b'.repeat(40),
  treeSha: 'c'.repeat(40), policyHash: 'd'.repeat(64), ruleId: 'ts/no-non-null-assertion',
  file: 'src/日本 語/value.ts', line: 3, column: 9,
};
const rootSigningKey = 'synthetic-root-key';
const receipt = createTaskException(
  target,
  { signedBy: 'root-r', reason: 'Narrowing is proven upstream.', proof: 'synthetic proof', expiresAt: '2030-01-02T00:00:00Z' },
  { rootSigningKey, authorizedRoots: ['root-r'] },
  '2030-01-01T00:00:00.000Z',
);
const entry = exceptionSummary(receipt);

test('finding text names one exact finding and prefers a fix', () => {
  assert.equal(
    exceptionFindingText(target),
    'task-759: src/日本 語/value.ts:3:9 violates ts/no-non-null-assertion. '
      + `Prefer fixing the finding over requesting an exception. Exception target ${exceptionTargetId(target)}.`,
  );
});

test('summary lists the approval without the signature or key', () => {
  assert.equal(entry, [
    'policy:exception src/日本 語/value.ts:3:9',
    'rule ts/no-non-null-assertion',
    'signedBy "root-r"',
    'signedAt 2030-01-01T00:00:00.000Z',
    'expiresAt 2030-01-02T00:00:00Z',
    'reason "Narrowing is proven upstream."',
    'proof "synthetic proof"',
    `target ${exceptionTargetId(target)}`,
    `digest ${receipt.digest}`,
  ].join('; '));
  assert.equal(entry.includes(receipt.signature), false);
  assert.equal(entry.includes(rootSigningKey), false);
});

test('escapes separators and control characters in every raw field', () => {
  const hostile = 'a, b\n\r\t\u0000\u007f\u0085  ‮\u{e0001}"; digest \\';
  const hostileReceipt: ExceptionReceipt = {
    ...receipt, target: { ...target, file: `src/${hostile}.ts`, taskId: hostile },
    signedBy: hostile, reason: hostile, proof: hostile, signedAt: hostile, expiresAt: hostile, digest: hostile,
  };
  for (const text of [exceptionSummary(hostileReceipt), exceptionFindingText(hostileReceipt.target)]) {
    assert.doesNotMatch(text, /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u);
  }
  const summary = exceptionSummary(hostileReceipt);
  assert.equal(summary.includes(', '), false);
  const quoted = /reason ("(?:[^"\\]|\\.)*")/u.exec(summary)?.[1];
  assert.equal(JSON.parse(quoted ?? 'null'), hostile);
  assert.equal(hasExceptionSummary(`lint, ${summary}, tests`, hostileReceipt), true);
});

test('requires the exact summary as a discrete entry', () => {
  for (const summary of [entry, `${entry}, tests`, `lint, ${entry}`, `lint, a,b, ${entry}, tests`]) {
    assert.equal(hasExceptionSummary(summary, receipt), true, summary);
  }
  const rejected = [
    '', 'policy:exception', entry.slice(0, -1), entry.slice(1), `x${entry}`, `${entry}x`, `lint,${entry}`,
    `${entry},tests`, `lint ${entry}`, `${entry} `, `${entry}; extra`,
  ];
  for (const summary of rejected) assert.equal(hasExceptionSummary(summary, receipt), false, summary);
});

test('rejects a summary for a different receipt', () => {
  const others: ExceptionReceipt[] = [
    { ...receipt, digest: 'e'.repeat(64) },
    { ...receipt, reason: 'Narrowing is proven upstream' },
    { ...receipt, target: { ...target, file: 'other/日本 語/value.ts' } },
    { ...receipt, target: { ...target, headSha: 'e'.repeat(40) } },
  ];
  for (const other of others) assert.equal(hasExceptionSummary(entry, other), false, exceptionSummary(other));
});

test('does not accept an entry smuggled inside another reason', () => {
  const carrier = { ...receipt, reason: `x, ${entry}, y` };
  assert.equal(hasExceptionSummary(exceptionSummary(carrier), receipt), false);
  assert.equal(hasExceptionSummary(exceptionSummary(carrier), carrier), true);
});
