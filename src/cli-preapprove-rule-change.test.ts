import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { delimiter, dirname, join } from 'node:path';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { defaultVerdictLedgerPath, loadVerdictLedger, pendingRuleApprovalsPath } from './core/verdict-ledger.js';
import { defaultWorkStorePath } from './core/work.js';
import { envWithoutGh, makeFixture } from './work-cli.test.fixture.js';
import type { RepoFixture } from './work-cli.test.fixture.js';

const obsoleteTest = "import test from 'node:test';\ntest('obsolete', () => {});\n";

function standalone(t: TestContext, env: NodeJS.ProcessEnv = {}) {
  const fx = makeFixture(t, { 'app.js': 'export const x = 1;\n', 'obsolete.test.js': obsoleteTest, 'extra.test.js': obsoleteTest });
  const baseSha = fx.git(fx.repo, 'rev-parse', 'HEAD');
  fx.git(fx.repo, 'switch', '-qc', 'topic');
  fx.git(fx.repo, 'rm', '-q', 'obsolete.test.js');
  fx.git(fx.repo, 'commit', '-qm', 'Remove obsolete test');
  const runEnv = { ...fx.env, ...env };
  const run = (args: readonly string[]) => fx.run(args, { env: runEnv });
  const json = async (args: readonly string[], code = 0): Promise<unknown> => {
    const result = await run([...args, '--json']);
    assert.equal(result.code, code, result.stderr || result.stdout);
    return JSON.parse(result.stdout);
  };
  const pendingPath = pendingRuleApprovalsPath(defaultVerdictLedgerPath({ evidenceDir: fx.stateDir() }));
  const approve = (pr: string, by: string, ...extra: string[]) => run([
    'pr', 'approve-rule-change', '--current', '--pr', pr, '--owner', 'builder', '--by', by,
    '--reason', 'Obsolete behavior', '--proof', `review/${pr}`, '--base', baseSha, '--json', ...extra,
  ]);
  const review = (pr: string, verifier = 'reviewer', ...extra: string[]) => run([
    'pr', 'record-review', '--pr', pr, '--owner', 'builder', '--verifier', verifier, '--decision', 'pass',
    '--summary', 'Checked', '--evidence', 'ran tests', '--base', baseSha, '--json', ...extra,
  ]);
  const ledger = () => loadVerdictLedger(defaultVerdictLedgerPath({ evidenceDir: fx.stateDir() }));
  const commitFile = (name: string, contents: string) => {
    writeFileSync(join(fx.repo, name), contents);
    fx.git(fx.repo, 'add', '--', name);
    fx.git(fx.repo, 'commit', '-qm', `Update ${name}`);
  };
  return { fx, baseSha, run, json, approve, review, ledger, pendingPath, commitFile };
}

function readPending(path: string): { version: number; approvals: Array<Record<string, unknown>> } {
  return JSON.parse(readFileSync(path, 'utf8'));
}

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

test('unsigned mode: approval writes no verdict, the pass keeps its metrics, and edits or other PRs cannot reuse it', async (t) => {
  const { fx, json, run, approve, review, ledger, pendingPath, baseSha, commitFile } = standalone(t);
  const blocked = await review('42');
  assert.equal(blocked.code, 1, blocked.stdout);
  assert.match(blocked.stderr, /countersign/i);

  const selfSigned = await approve('42', 'builder');
  assert.match(selfSigned.stderr, /other than the author/i);
  const noOwner = await run([
    'pr', 'approve-rule-change', '--current', '--pr', '42', '--by', 'root', '--reason', 'r', '--proof', 'p', '--base', baseSha,
  ]);
  assert.equal(noOwner.code, 1);
  assert.match(noOwner.stderr, /--owner is required/);
  assert.equal(existsSync(pendingPath), false);

  const approved = await approve('42', 'root');
  assert.equal(approved.code, 0, approved.stderr);
  assert.deepEqual(await json(['pr', 'list-reviews']), []);
  assert.deepEqual(await ledger(), []);
  const check = ['pr', 'check-review', '--pr', '42', '--base', baseSha];
  assert.partialDeepStrictEqual(await json(check, 1), { valid: false });

  const otherPr = await review('43');
  assert.equal(otherPr.code, 1, otherPr.stdout);
  assert.deepEqual(await ledger(), []);

  const asApprover = await review('42', 'root');
  assert.equal(asApprover.code, 1, asApprover.stdout);
  assert.match(asApprover.stderr, /approver must differ from the reviewer/i);
  assert.deepEqual(await ledger(), []);

  commitFile('extra.test.js', "import test from 'node:test';\ntest('changed', () => {});\n");
  commitFile('app.js', 'export const x = 2;\n');
  const edited = await review('42');
  assert.equal(edited.code, 1, edited.stdout);
  assert.deepEqual(await ledger(), []);
  fx.git(fx.repo, 'rm', '-q', 'extra.test.js');
  fx.git(fx.repo, 'commit', '-qm', 'Remove extra test');
  assert.equal((await approve('42', 'root')).code, 0);

  const passed = await review('42', 'reviewer', '--model', 'review-model', '--cost', '0.25', '--attempts', '1', '--duration-ms', '450');
  assert.equal(passed.code, 0, passed.stderr);
  assert.partialDeepStrictEqual(JSON.parse(passed.stdout), {
    decision: 'pass', liveEvidence: ['ran tests'],
    metrics: { model: 'review-model', attempts: 1, durationMs: 450, estimatedCostUsd: 0.25 },
    countersign: { signedBy: 'root' },
  });
  assert.deepEqual(readPending(pendingPath).approvals, []);
  assert.partialDeepStrictEqual(await json(check), { valid: true });

  fx.git(fx.repo, 'switch', '-q', 'main');
  writeFileSync(join(fx.repo, 'unrelated.txt'), 'trunk\n');
  fx.git(fx.repo, 'add', '--', 'unrelated.txt');
  fx.git(fx.repo, 'commit', '-qm', 'Move trunk');
  fx.git(fx.repo, 'switch', '-q', 'topic');
  fx.git(fx.repo, 'rebase', 'main');
  assert.partialDeepStrictEqual(await json(['pr', 'check-review', '--pr', '42']), { valid: true, carriedByPatchId: true });
  assert.equal(fx.git(fx.repo, 'status', '--porcelain'), '');
});

test('a failing review never needs approval, and approval needs a clean tree and a real gate loosening', async (t) => {
  const { fx, run, approve, ledger, baseSha, commitFile } = standalone(t);
  const failed = await run([
    'pr', 'record-review', '--pr', '42', '--owner', 'builder', '--verifier', 'reviewer', '--decision', 'fail',
    '--summary', 'Unsafe', '--evidence', 'ran tests', '--base', baseSha, '--json',
  ]);
  assert.equal(failed.code, 0, failed.stderr);
  assert.equal((await ledger()).length, 1);

  writeFileSync(join(fx.repo, 'scratch.txt'), 'dirty\n');
  const dirty = await approve('44', 'root');
  assert.equal(dirty.code, 1, dirty.stdout);
  assert.match(dirty.stderr, /uncommitted|untracked/i);
  fx.git(fx.repo, 'clean', '-fdq');

  const head = fx.git(fx.repo, 'rev-parse', 'HEAD');
  commitFile('plain.txt', 'no loosening\n');
  const plain = await run([
    'pr', 'approve-rule-change', '--current', '--pr', '45', '--owner', 'builder', '--by', 'root', '--reason', 'r',
    '--proof', 'p', '--base', head, '--json',
  ]);
  assert.equal(plain.code, 1, plain.stdout);
  assert.match(plain.stderr, /No gate loosening/);
});

function offlineEnv(fx: RepoFixture): NodeJS.ProcessEnv {
  const env = envWithoutGh(fx.env, fx.root);
  return { ...env, PATH: `${join(fx.root, 'no-gh-bin')}${delimiter}${dirname(process.execPath)}` };
}

const keepTest = "import test from 'node:test'; import assert from 'node:assert/strict'; import { value } from './app.mjs'; "
  + "test('keep', () => { assert.equal(value(), 2); });\n";

test('linked task: owner comes from the task, a rejected change stays rejected, and fresh approved content passes', async (t) => {
  const fx = makeFixture(t, {
    'app.mjs': 'export const value = () => 2;\n',
    'keep.test.mjs': keepTest,
    'obsolete.test.mjs': "import test from 'node:test'; test('legacy', () => {});\n",
  });
  const env = offlineEnv(fx);
  const run = (args: readonly string[]) => fx.run(args, { env });
  const added = await run(['task', 'add', 'Remove obsolete test', '--change', '--owner', 'builder', '--json']);
  assert.equal(added.code, 0, added.stderr);
  const worktree = (JSON.parse(added.stdout) as { item: { binding: { worktreeRoot: string } } }).item.binding.worktreeRoot;
  const repro = await run(['task', 'reproduce', 'task-1', '--accept-passing-base', '--',
    process.execPath, '--test', '--test-reporter=tap', 'keep.test.mjs']);
  assert.equal(repro.code, 0, repro.stderr);
  fx.git(worktree, 'rm', '-q', 'obsolete.test.mjs');
  fx.git(worktree, 'commit', '-qm', 'Remove obsolete test');
  assert.equal((await run(['task', 'run-checks', 'task-1'])).code, 0);

  const approve = (...extra: string[]) => run([
    'pr', 'approve-rule-change', '--current', '--pr', 'work:task-1', '--by', 'root', '--reason', 'Legacy', '--proof', 'review/1',
    '--json', ...extra,
  ]);
  const record = (decision: string) => run([
    'task', 'record-review', 'task-1', `--${decision}`, '--by', 'reviewer', '--evidence', 'verified keep.test.mjs', '--json',
  ]);
  const pendingPath = pendingRuleApprovalsPath(defaultVerdictLedgerPath({ evidenceDir: fx.stateDir() }));
  const ledgerPath = defaultVerdictLedgerPath({ evidenceDir: fx.stateDir() });
  const ledger = () => loadVerdictLedger(ledgerPath);

  const wrongOwner = await approve('--owner', 'someone-else');
  assert.equal(wrongOwner.code, 1, wrongOwner.stdout);
  assert.match(wrongOwner.stderr, /--owner does not match/);
  assert.equal(existsSync(pendingPath), false);
  const selfSigned = await run([
    'pr', 'approve-rule-change', '--current', '--pr', 'work:task-1', '--by', 'builder', '--reason', 'r', '--proof', 'p',
  ]);
  assert.match(selfSigned.stderr, /other than the author/i);

  const blocked = await record('pass');
  assert.equal(blocked.code, 1, blocked.stdout);
  assert.match(blocked.stderr, /countersign|approve-rule-change/i);

  const failed = await record('fail');
  assert.equal(failed.code, 0, failed.stderr);
  const approved = await approve('--owner', 'builder');
  assert.equal(approved.code, 0, approved.stderr);
  assert.equal((await run(['task', 'run-checks', 'task-1'])).code, 0);
  const storeBefore = readFileSync(defaultWorkStorePath(fx.stateDir()), 'utf8');
  const ledgerBefore = readFileSync(ledgerPath, 'utf8');
  const pendingBefore = readFileSync(pendingPath, 'utf8');
  const repeated = await record('pass');
  assert.equal(repeated.code, 1, repeated.stdout);
  assert.match(repeated.stderr, /This change was already rejected/);
  assert.equal(readFileSync(defaultWorkStorePath(fx.stateDir()), 'utf8'), storeBefore);
  assert.equal(readFileSync(ledgerPath, 'utf8'), ledgerBefore);
  assert.equal(readFileSync(pendingPath, 'utf8'), pendingBefore);

  writeFileSync(join(worktree, 'app.mjs'), 'export const value = () => 2;\nexport const fresh = true;\n');
  fx.git(worktree, 'add', '-A');
  fx.git(worktree, 'commit', '-qm', 'Fresh content');
  assert.equal((await run(['task', 'run-checks', 'task-1'])).code, 0);
  const stale = await record('pass');
  assert.equal(stale.code, 1, stale.stdout);
  assert.equal(readFileSync(ledgerPath, 'utf8'), ledgerBefore);

  assert.equal((await approve()).code, 0);
  const passed = await record('pass');
  assert.equal(passed.code, 0, passed.stderr);
  assert.equal((JSON.parse(passed.stdout) as { item: { stage: string } }).item.stage, 'review-passed');
  assert.deepEqual(readPending(pendingPath).approvals, []);
  assert.equal((await ledger()).length, 1);
});
