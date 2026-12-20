import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import test from 'node:test';
import { readPending, standalone } from './cli-preapprove-rule-change.test.fixture.js';
import { defaultVerdictLedgerPath } from './core/verdict-ledger.js';

test('signed mode: root approval comes first, every tampered field is refused, and the review then validates', async (t) => {
  const unkeyed = standalone(t, {
    SVEGA_VERIFIER_SIGNING_KEY: 'verifier-secret',
    SVEGA_AUTHORIZED_VERIFIERS: 'reviewer,root',
    SVEGA_AUTHORIZED_ROOTS: 'root',
    SVEGA_REQUIRE_SIGNED_RECEIPTS: 'true',
  });
  const missingKey = await unkeyed.approve('42', 'root');
  assert.equal(missingKey.code, 1, missingKey.stdout);
  assert.match(missingKey.stderr, /root signing key/i);
  assert.equal(existsSync(unkeyed.pendingPath), false);

  const rooted = standalone(t, {
    SVEGA_VERIFIER_SIGNING_KEY: 'verifier-secret',
    SVEGA_ROOT_SIGNING_KEY: 'root-secret',
    SVEGA_AUTHORIZED_VERIFIERS: 'reviewer,root',
    SVEGA_AUTHORIZED_ROOTS: 'root',
    SVEGA_REQUIRE_SIGNED_RECEIPTS: 'true',
  });
  const unauthorized = await rooted.approve('42', 'stranger');
  assert.match(unauthorized.stderr, /authorized Root/i);
  const selfSigned = await rooted.approve('42', 'builder');
  assert.match(selfSigned.stderr, /other than the author/i);
  assert.equal(existsSync(rooted.pendingPath), false);
  assert.deepEqual(await rooted.ledger(), []);

  const approved = await rooted.approve('42', 'root');
  assert.equal(approved.code, 0, approved.stderr);
  assert.deepEqual(await rooted.ledger(), []);
  const original = readFileSync(rooted.pendingPath, 'utf8');
  const [entry] = readPending(rooted.pendingPath).approvals;
  assert.ok(entry);

  const tampers: Array<readonly [string, (value: Record<string, unknown>) => Record<string, unknown>]> = [
    ['ownerId', (value) => ({ ...value, ownerId: 'someone-else' })],
    ['treeSha', (value) => ({ ...value, treeSha: 'f'.repeat(40) })],
    ['gateLoosening', (value) => ({ ...value, gateLoosening: [{ kind: 'check-disabled', file: 'x', detail: 'y' }] })],
    ['signedBy', (value) => ({ ...value, countersign: { ...(value.countersign as object), signedBy: 'root2' } })],
    ['signature', (value) => ({ ...value, countersign: { ...(value.countersign as object), signature: '0'.repeat(64) } })],
    ['approvalDigest', (value) => ({ ...value, approvalDigest: '0'.repeat(64) })],
  ];
  for (const [field, tamper] of tampers) {
    writeFileSync(rooted.pendingPath, JSON.stringify({ version: 1, approvals: [tamper(entry)] }));
    const refused = await rooted.review('42');
    assert.equal(refused.code, 1, `${field}: ${refused.stdout}`);
    assert.deepEqual(await rooted.ledger(), [], field);
  }
  writeFileSync(rooted.pendingPath, original);

  const asApprover = await rooted.review('42', 'root');
  assert.equal(asApprover.code, 1, asApprover.stdout);
  assert.match(asApprover.stderr, /approver must differ from the reviewer/i);
  assert.deepEqual(await rooted.ledger(), []);

  const passed = await rooted.review('42');
  assert.equal(passed.code, 0, passed.stderr);
  assert.deepEqual(readPending(rooted.pendingPath).approvals, []);
  const check = ['pr', 'check-review', '--pr', '42', '--base', rooted.baseSha];
  assert.partialDeepStrictEqual(await rooted.json(check), { valid: true });
  const [receipt] = await rooted.ledger();
  assert.ok(receipt?.signature && receipt.countersign?.signature);
  const ledgerPath = defaultVerdictLedgerPath({ evidenceDir: rooted.fx.stateDir() });
  writeFileSync(ledgerPath, JSON.stringify([{ ...receipt, summary: 'Tampered claim' }]));
  assert.partialDeepStrictEqual(await rooted.json(check, 1), { valid: false });
  writeFileSync(ledgerPath, JSON.stringify([{ ...receipt, countersign: { ...receipt.countersign, signature: '0'.repeat(64) } }]));
  assert.partialDeepStrictEqual(await rooted.json(check, 1), { valid: false });
});
