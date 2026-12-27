import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { rmSync } from 'node:fs';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import type { ExceptionReceipt, VerdictAuthPolicy, VerdictRecord, WorkItem } from '../types.js';
import { tryCommitAllLooseSync } from './git.js';
import { tryExecFixtureGitSync as tryExecGitSyncInProcess } from './git-operations.test.fixture.js';
import { detectLandingCommands } from './guard-engine.js';
import { evaluateLandingGuard, type LandingGuardInput } from './landing-guard.js';
import { exceptionSummary } from './task-exception-text.js';
import { createTaskException } from './task-exception.js';
import {
  computeDeltaFingerprint, computeGitPatchId, computeVerdictReceiptDigest, signReceiptDigest,
} from './verdict-ledger.js';

const SIGNED = '2020-01-02T00:00:00.000Z';
const NOW = '2020-01-02T00:30:00.000Z';
const EXPIRES = '2020-01-02T01:00:00.000Z';
const POLICY = 'e'.repeat(64);

const auth: VerdictAuthPolicy = {
  rootSigningKey: 'synthetic-root-key', verifierSigningKey: 'synthetic-verifier-key',
  authorizedRoots: ['root-r'], requireSignedReceipts: true,
};

const rule: LandingGuardInput['rule'] = {
  enabled: true, enforce: 'locked', origin: { packId: 'org-policy', scope: 'org', source: 'file:///org' },
};

const gitIdentityEnv: NodeJS.ProcessEnv = {
  PATH: process.env.PATH,
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_ATTR_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_AUTHOR_NAME: 'Test',
  GIT_AUTHOR_EMAIL: 'test@example.test',
  GIT_COMMITTER_NAME: 'Test',
  GIT_COMMITTER_EMAIL: 'test@example.test',
};

interface SharedGuardFixture {
  readonly guard: (command: string, overrides: Partial<LandingGuardInput>) => ReturnType<typeof evaluateLandingGuard>;
  readonly task: (gateException?: ExceptionReceipt) => WorkItem;
  readonly ordinary: VerdictRecord;
  readonly excepted: VerdictRecord;
  readonly exception: ExceptionReceipt;
}

let sharedGuardFixturePromise: Promise<SharedGuardFixture> | undefined;

async function buildSharedGuardFixture(): Promise<SharedGuardFixture> {
  const parent = await mkdtemp(join(tmpdir(), 'svega guard ü '));
  process.once('exit', () => {
    try { rmSync(parent, { recursive: true, force: true }); } catch {}
  });
  const root = join(parent, 'a dir ü');
  await mkdir(join(root, 'src'), { recursive: true });
  const git = (...args: string[]) => (
    tryExecGitSyncInProcess(root, args, gitIdentityEnv)
    ?? execFileSync('git', args, { cwd: root, env: gitIdentityEnv, encoding: 'utf8' })
  ).trim();
  const commit = async (content: string) => {
    await writeFile(join(root, 'src/index.ts'), content);
    const fast = tryCommitAllLooseSync(root, { message: 'change', authorName: 'Test', authorEmail: 'test@example.test' });
    if (fast !== undefined) return fast;
    git('add', '.');
    git('commit', '-q', '-m', 'change');
    return git('rev-parse', 'HEAD');
  };
  if (tryExecGitSyncInProcess(parent, ['init', '--template=', '-q', '-b', 'main', root], gitIdentityEnv) === undefined) {
    git('init', '-q', '-b', 'main');
  }
  const base = await commit('export const value = 1;\n');
  git('update-ref', 'refs/remotes/origin/main', base);
  git('symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main');
  git('checkout', '-q', '-b', 'change');
  const head = await commit('export const value = 2;\n');
  const tree = git('rev-parse', `${head}^{tree}`);
  const exception = createTaskException(
    {
      taskId: 'task-1', ownerId: 'ana', baseSha: base, headSha: head, treeSha: tree,
      policyHash: POLICY, ruleId: 'ts/no-non-null-assertion', file: 'src/index.ts', line: 1, column: 1,
    },
    { signedBy: 'root-r', reason: 'Checked twice.', proof: 'synthetic proof', expiresAt: EXPIRES },
    auth, SIGNED,
  );
  const plain: VerdictRecord = {
    prRef: '42', baseSha: base, headSha: head, policyHash: POLICY,
    patchId: await computeGitPatchId(root, base, head),
    deltaFingerprint: await computeDeltaFingerprint(root, base, head),
    ownerId: 'ana', verifierId: 'ben', decision: 'pass', summary: 'Exercised.', liveEvidence: ['synthetic run'],
    gateSummary: 'tsc:pass', gateLoosening: [], recordedAt: NOW,
  };
  const sign = (unsigned: VerdictRecord): VerdictRecord => {
    const receiptDigest = computeVerdictReceiptDigest(unsigned);
    return { ...unsigned, receiptDigest, signature: signReceiptDigest(receiptDigest, 'synthetic-verifier-key') };
  };
  const ordinary = sign(plain);
  const excepted = sign({ ...plain, gateSummary: `tsc:pass, ${exceptionSummary(exception)}`, exception });

  const task = (gateException?: ExceptionReceipt): WorkItem => ({
    id: 'task-1', title: 'Change value', kind: 'change', ownerId: 'ana', stage: 'checks-passed', pr: 42,
    binding: { ownership: 'external', worktreeRoot: root, branch: 'change', baseRef: 'origin/main', baseSha: base },
    rebases: 0, failedVerdicts: 0, reproAttempts: 0, createdAt: NOW, updatedAt: NOW, history: [],
    gate: {
      headSha: head, treeSha: tree, baseSha: base, policyHash: POLICY, summary: 'pass', ranAt: NOW,
      checks: [{ tool: 'tsc', status: gateException === undefined ? 'pass' : 'exception' }],
      ...(gateException === undefined ? {} : { exception: gateException }),
    },
  });

  const guard = async (command: string, overrides: Partial<LandingGuardInput>) => {
    const [intent, ...rest] = detectLandingCommands(command);
    assert.ok(intent !== undefined && rest.length === 0, command);
    return evaluateLandingGuard({
      intent, repoRoot: root, repoSlug: 'owner/repo', rule, ledger: [], workItems: [], policyHash: POLICY,
      authPolicy: auth, deadlineMs: 30_000,
      resolvePullRequest: async () => ({ number: 42, headBranch: 'change', baseBranch: 'main', headSha: head }),
      ...overrides,
    });
  };

  return { guard, task, ordinary, excepted, exception };
}

async function fixture(t: TestContext): Promise<SharedGuardFixture> {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.parse(NOW) });
  sharedGuardFixturePromise ??= buildSharedGuardFixture();
  return sharedGuardFixturePromise;
}

const MERGES = [
  'gh pr merge 42', 'gh pr merge 42 --squash', 'gh pr merge 42 --auto', 'gh pr merge',
  'gh pr merge change --merge', 'gh api repos/owner/repo/pulls/42/merge -X PUT',
];
const PUSHES = ['git push origin change:main', 'git push origin HEAD:main', 'git push --force origin change:main'];

test('ordinary verdicts still authorize direct merges and protected pushes', async (t) => {
  const { guard, task, ordinary } = await fixture(t);
  for (const command of [...MERGES, ...PUSHES]) {
    for (const workItems of [[], [task()]]) {
      const verdict = await guard(command, { ledger: [ordinary], workItems });
      assert.equal(verdict.action, 'allow', command);
    }
  }
});

test('an exception verdict blocks every direct merge and names the checked route', async (t) => {
  const { guard, task, excepted, exception } = await fixture(t);
  for (const command of MERGES) {
    for (const [workItems, suggested, route] of [
      [[], 'svega task status', /original workspace.*fresh check without the exception/i],
      [[task()], 'svega task check-merge task-1', /svega task merge/],
      [[task(exception)], 'svega task check-merge task-1', /svega task merge/],
    ] as const) {
      const verdict = await guard(command, { ledger: [excepted], workItems });
      assert.equal(verdict.action, 'block', command);
      assert.equal(verdict.ruleId, 'landing/required', command);
      assert.equal(verdict.suggestedCommand, suggested, command);
      assert.match(verdict.reason, /policy exception/i, command);
      assert.match(verdict.reason, route, command);
      assert.doesNotMatch(`${verdict.reason} ${verdict.suggestedCommand ?? ''}`, /svega pr /, command);
    }
  }
});

test('an exception on the task checks blocks a direct merge with an ordinary verdict', async (t) => {
  const { guard, task, ordinary, exception } = await fixture(t);
  for (const command of MERGES) {
    const verdict = await guard(command, { ledger: [ordinary], workItems: [task(exception)] });
    assert.equal(verdict.action, 'block', command);
    assert.equal(verdict.suggestedCommand, 'svega task check-merge task-1', command);
    assert.match(verdict.reason, /policy exception/i, command);
  }
});

test('an exception verdict never authorizes a protected push', async (t) => {
  const { guard, task, excepted, exception } = await fixture(t);
  for (const command of PUSHES) {
    for (const [workItems, suggested] of [
      [[], 'svega task status'],
      [[task(exception)], 'svega task check-merge task-1'],
    ] as const) {
      const verdict = await guard(command, { ledger: [excepted], workItems });
      assert.equal(verdict.action, 'block', command);
      assert.match(verdict.reason, /lands unverified commits/, command);
      assert.equal(verdict.suggestedCommand, suggested, command);
    }
  }
});

test('exceptions leave unprotected and unrelated commands alone', async (t) => {
  const { guard, task, excepted, exception } = await fixture(t);
  const given = { ledger: [excepted], workItems: [task(exception)] };
  for (const command of [...MERGES, ...PUSHES]) {
    const verdict = await guard(command, { ...given, rule: { ...rule, branches: ['release/*'] } });
    assert.equal(verdict.action, 'allow', command);
  }
  for (const command of ['git push origin change', 'git push origin change:feature', 'gh pr merge 42 --repo other/repo']) {
    assert.equal((await guard(command, given)).action, 'allow', command);
  }
});

test('an expired exception keeps the existing missing-review block', async (t) => {
  const { guard, task, excepted, exception } = await fixture(t);
  t.mock.timers.setTime(Date.parse(EXPIRES));
  const verdict = await guard('gh pr merge 42', { ledger: [excepted], workItems: [task(exception)] });
  assert.equal(verdict.action, 'block');
  assert.match(verdict.reason, /no independent passing review/);
});
