import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { exceptionTargetId } from '../core/task-exception-target.js';
import { tryExecFixtureGitSync as tryExecGitSyncInProcess } from '../core/git-operations.test.fixture.js';
import { withAmbientEnv } from '../core/signing-env.js';
import { computeDeltaFingerprint, computeGitPatchId, recordVerdict } from '../core/verdict-ledger.js';
import { appendTaskException } from '../core/work-exception.js';
import { applyGate, applyVerdict, reconcile } from '../core/work.js';
import type {
  ExceptionReceipt, ExceptionTarget, GateReport, VerdictAuthPolicy, VerdictRecord, WorkItem, WorkObservation,
} from '../types.js';
import { observeWork, runWorkGate } from './work.js';

export const CREATED = '2030-01-01T00:00:00.000Z';
export const RAN = '2030-01-01T01:00:00.000Z';
export const SIGNED = '2030-01-01T02:00:00.000Z';
export const BEFORE_SIGNED = '2030-01-01T01:59:59.999Z';
export const LATER = '2030-01-01T03:00:00.000Z';
export const LAST = '2030-01-01T23:59:59.999Z';
export const EXPIRES = '2030-01-02T00:00:00.000Z';
export const TREE = 'c'.repeat(40);
export const POLICY_HASH = 'e'.repeat(64);
export const MISMATCH = 'The task check and the recorded review disagree on the policy exception. Run new checks and a fresh independent review.';
export const EXPIRED = 'Policy exception is expired or not yet valid. Run new checks.';

export const auth: VerdictAuthPolicy = { rootSigningKey: 'synthetic-root-key', authorizedRoots: ['root-r'] };
export const approval = { signedBy: 'root-r', reason: 'Narrowed, upstream.', proof: 'synthetic proof', expiresAt: EXPIRES };

export type Passed = Extract<WorkItem, { readonly stage: 'checks-passed' }>;
export type Reviewed = Extract<WorkItem, { readonly stage: 'review-passed' }>;

export interface BuiltScenario {
  readonly root: string;
  readonly base: string;
  readonly head: string;
  readonly commit: (file: string, text: string) => string;
  readonly ledger: string;
  readonly target: ExceptionTarget;
  readonly passed: Passed;
  readonly reviewed: Reviewed;
  readonly record: VerdictRecord;
  readonly receipt: ExceptionReceipt | undefined;
  readonly another: (change: {
    readonly exception?: ExceptionReceipt;
    readonly gateSummary?: string;
  }) => Promise<VerdictRecord>;
  readonly cleanup: () => void;
}

const isolatedGitEnv: NodeJS.ProcessEnv = {
  ...process.env,
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_ATTR_NOSYSTEM: '1',
};

function createRepository() {
  const root = mkdtempSync(join(tmpdir(), 'svega observe ü '));
  const git = (...args: string[]): string => {
    const full = ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...args];
    const fast = withAmbientEnv(isolatedGitEnv, () => tryExecGitSyncInProcess(root, full));
    if (fast !== undefined) return fast.trim();
    return execFileSync('git', full, { cwd: root, env: isolatedGitEnv, encoding: 'utf8' }).trim();
  };
  const commit = (file: string, text: string): string => {
    writeFileSync(join(root, file), text);
    git('add', file);
    git('commit', '-qm', file);
    return git('rev-parse', 'HEAD');
  };
  git('init', '-q', '-b', 'main');
  const base = commit('base.txt', 'base\n');
  git('checkout', '-qb', 'topic');
  const head = commit('change.txt', 'change\n');
  return { root, base, head, commit };
}

async function buildScenario(excepted = true): Promise<BuiltScenario> {
  return withAmbientEnv(isolatedGitEnv, async () => {
  const repo = createRepository();
  const ledger = mkdtempSync(join(tmpdir(), 'svega observe ledger '));
  const { root, base, head } = repo;
  const target: ExceptionTarget = {
    taskId: 'task-1', ownerId: 'ana', baseSha: base, headSha: head, treeSha: TREE, policyHash: POLICY_HASH,
    ruleId: 'ts/no-non-null-assertion', file: 'src/a dir ü/index.ts', line: 3, column: 7,
  };
  const report: GateReport = {
    stack: 'node-ts', worktreeRoot: root, baseSha: base, status: excepted ? 'fail' : 'pass', totalDurationMs: 1,
    checks: [{
      tool: 'tsc', mode: 'baseline-fingerprint', status: 'pass', command: 'tsc --noEmit', durationMs: 1,
      blocking: [], suppressedBaselineCount: 0,
    }, {
      tool: 'policy', mode: 'baseline-fingerprint', command: 'svega TypeScript policy audit', durationMs: 1,
      suppressedBaselineCount: 0, status: excepted ? 'fail' : 'pass',
      blocking: excepted ? [{
        tool: 'policy', ruleId: target.ruleId, file: target.file, line: 3, column: 7, severity: 'error', message: 'Null.',
      }] : [],
    }],
  };
  const start: WorkItem = {
    id: 'task-1', title: 'Add flag', ownerId: 'ana', kind: 'change', stage: 'in-progress',
    binding: { ownership: 'vega', worktreeRoot: root, branch: 'topic', baseRef: 'main', baseSha: base },
    rebases: 0, failedVerdicts: 0, reproAttempts: 0, createdAt: CREATED, updatedAt: CREATED,
    history: [{ at: CREATED, from: 'none', to: 'created', cause: 'add' }],
  };
  const gate = (item: WorkItem, now: string) => runWorkGate({
    item, headSha: head, baseSha: base, policyHash: POLICY_HASH, now, authPolicy: auth,
    snapshot: async () => TREE, check: async () => report,
    test: async () => ({
      tool: 'node-test', mode: 'unit', status: 'pass', exitCode: 0, durationMs: 1, command: 'node --test',
      stdout: '', stderr: '', execution: { status: 'success' },
    }),
    testModeName: 'unit',
  });
  let ready: WorkItem = start;
  if (excepted) {
    const failed = applyGate(start, await gate(start, RAN), RAN);
    ready = appendTaskException(failed, exceptionTargetId(target), approval, auth, SIGNED);
  }
  const passed = applyGate(ready, await gate(ready, LATER), LATER);
  assert.ok(passed.stage === 'checks-passed');
  const receipt = passed.gate.exception;
  assert.equal(receipt !== undefined, excepted);
  const input = {
    prRef: 'work:task-1', baseSha: base, headSha: head, patchId: await computeGitPatchId(root, base, head),
    deltaFingerprint: await computeDeltaFingerprint(root, base, head), policyHash: POLICY_HASH, ownerId: 'ana',
    verifierId: 'ben', decision: 'pass' as const, summary: 'Exercised.', liveEvidence: ['synthetic run'],
    gateSummary: passed.gate.summary, gateLoosening: [],
    ...(receipt === undefined ? {} : { exception: receipt }),
  };
  const record = await recordVerdict(join(ledger, 'verdicts.json'), input, auth);
  const reviewed = applyVerdict(passed, {
    decision: 'pass', prRef: record.prRef, verifierId: 'ben', headSha: head, patchId: record.patchId,
    recordedAt: record.recordedAt,
  }, LATER);
  assert.ok(reviewed.stage === 'review-passed');
  let seq = 0;
  const another = async (change: Partial<typeof input> & { readonly exception?: ExceptionReceipt }) =>
    withAmbientEnv(isolatedGitEnv, () => recordVerdict(join(ledger, `other-${++seq}.json`), { ...input, ...change }, auth));
  const cleanup = () => {
    rmSync(root, { recursive: true, force: true });
    rmSync(ledger, { recursive: true, force: true });
  };
  return { ...repo, ledger, target, passed, reviewed, record, receipt, another, cleanup };
  });
}

export function createScenarioLoader() {
  let sharedExcepted: BuiltScenario | undefined;
  return {
    cleanup: () => sharedExcepted?.cleanup(),
    scenario: async (t: TestContext, excepted = true, options?: { readonly dedicated?: boolean }): Promise<BuiltScenario> => {
      t.mock.timers.enable({ apis: ['Date'], now: Date.parse(LATER) });
      if (excepted && !options?.dedicated) {
        if (sharedExcepted === undefined) sharedExcepted = await buildScenario(true);
        return sharedExcepted;
      }
      const built = await buildScenario(excepted);
      t.after(built.cleanup);
      return built;
    },
  };
}

export function observe(item: WorkItem, ledgerRecord?: VerdictRecord): Promise<WorkObservation> {
  return withAmbientEnv(isolatedGitEnv, () => observeWork({
    item, trunkRef: 'main', skipRemote: true, authPolicy: auth, currentPolicyHash: POLICY_HASH, env: isolatedGitEnv,
    ...(ledgerRecord === undefined ? {} : { ledgerRecord }),
  }));
}

export async function assertInvalidated(item: Reviewed, record: VerdictRecord | undefined, reason: string, label: string) {
  const seen = await observe(item, record);
  assert.deepEqual(seen.verdictValid, { valid: false, carriedByPatchId: false, reason }, label);
  const next = reconcile(item, seen, LATER);
  assert.equal(next.item.stage, 'in-progress', label);
  assert.deepEqual(next.changes, [{ at: LATER, from: 'review-passed', to: 'in-progress', cause: 'observed', note: reason }], label);
  assert.deepEqual(next.item.history.slice(0, -1), item.history, label);
}
