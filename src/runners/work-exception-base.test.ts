import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { copyTemplateDirSync } from '../core/cache.js';
import { tryCommitAllLooseSync, tryExecGitSyncInProcess } from '../core/git.js';
import { exceptionTargetId } from '../core/task-exception-target.js';
import { computeDeltaFingerprint, computeGitPatchId, recordVerdict } from '../core/verdict-ledger.js';
import { appendTaskException } from '../core/work-exception.js';
import { applyGate, applyVerdict, createWork, reconcile } from '../core/work.js';
import type { ExceptionTarget, GateReport, VerdictAuthPolicy, WorkItem } from '../types.js';
import { defaultWorkExecutor, observeWork, runWorkGate, type RunWorkGateOptions, type WorkExecutor } from './work.js';

const POLICY_HASH = 'e'.repeat(64);
const UNPROVEN = /comparison base/;
const auth: VerdictAuthPolicy = { rootSigningKey: 'synthetic-root-key', authorizedRoots: ['root-r'] };

let cachedWorkExcBaseTpl: {
  readonly repoDir: string;
  readonly a: string;
  readonly b: string;
  readonly c: string;
  readonly tree: string;
} | undefined;

function getWorkExcBaseTemplate() {
  if (cachedWorkExcBaseTpl !== undefined) return cachedWorkExcBaseTpl;
  const tplRoot = realpathSync(mkdtempSync(join(tmpdir(), 'svega-exc-base-tpl-')));
  process.once('exit', () => {
    try { rmSync(tplRoot, { recursive: true, force: true }); } catch {}
  });
  const repoDir = join(tplRoot, 'repo');
  const tplEnv = {
    PATH: process.env.PATH, HOME: tplRoot, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_AUTHOR_NAME: 'ana', GIT_AUTHOR_EMAIL: 'ana@example.invalid',
    GIT_COMMITTER_NAME: 'ana', GIT_COMMITTER_EMAIL: 'ana@example.invalid',
  };
  const g = (...args: string[]) => (tryExecGitSyncInProcess(repoDir, args, tplEnv) ?? execFileSync('git', args, { cwd: repoDir, env: tplEnv, encoding: 'utf8' })).trim();
  const cm = (name: string) => {
    writeFileSync(join(repoDir, name), `${name}\n`);
    g('add', name);
    g('commit', '-qm', name);
    return g('rev-parse', 'HEAD');
  };
  if (tryExecGitSyncInProcess(tplRoot, ['init', '--template=', '-q', '-b', 'main', repoDir], tplEnv) === undefined) {
    execFileSync('git', ['init', '--template=', '-q', '-b', 'main', repoDir], { env: tplEnv });
  }
  const a = cm('a');
  g('checkout', '-qb', 'topic');
  const b = cm('b.ts');
  const c = cm('c');
  const tree = g('rev-parse', `${c}^{tree}`);
  cachedWorkExcBaseTpl = { repoDir, a, b, c, tree };
  return cachedWorkExcBaseTpl;
}

async function scenario(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'svega-exception-base-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, 'repo ü');
  const tpl = getWorkExcBaseTemplate();
  copyTemplateDirSync(tpl.repoDir, repo);
  const env = {
    PATH: process.env.PATH, HOME: root, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_AUTHOR_NAME: 'ana', GIT_AUTHOR_EMAIL: 'ana@example.invalid',
    GIT_COMMITTER_NAME: 'ana', GIT_COMMITTER_EMAIL: 'ana@example.invalid',
  };
  const git = (...args: string[]) => (tryExecGitSyncInProcess(repo, args, env) ?? execFileSync('git', args, { cwd: repo, env, encoding: 'utf8' })).trim();
  const commit = (name: string) => {
    writeFileSync(join(repo, name), `${name}\n`);
    const fast = tryCommitAllLooseSync(repo, { message: name, authorName: 'ana', authorEmail: 'ana@example.invalid' });
    if (fast !== undefined) return fast;
    git('add', name);
    git('commit', '-qm', name);
    return git('rev-parse', 'HEAD');
  };
  const { a, b, c, tree } = tpl;

  const now = new Date().toISOString();
  const target: ExceptionTarget = {
    taskId: 'task-1', ownerId: 'ana', baseSha: a, headSha: c, treeSha: tree, policyHash: POLICY_HASH,
    ruleId: 'ts/no-non-null-assertion', file: 'b.ts', line: 1, column: 1,
  };
  const report: GateReport = {
    stack: 'node-ts', worktreeRoot: repo, baseSha: a, status: 'fail', totalDurationMs: 2,
    checks: [
      { tool: 'tsc', mode: 'baseline-fingerprint', status: 'pass', command: 'tsc', durationMs: 1, blocking: [], suppressedBaselineCount: 0 },
      {
        tool: 'policy', mode: 'baseline-fingerprint', status: 'fail', command: 'svega TypeScript policy audit', durationMs: 1, suppressedBaselineCount: 0,
        blocking: [{
          tool: 'policy', ruleId: target.ruleId, file: target.file, line: 1, column: 1, severity: 'error', message: 'Check for null.',
        }],
      },
    ],
  };
  const gate = (item: WorkItem) => {
    const options: RunWorkGateOptions = {
      item, headSha: c, baseSha: a, policyHash: POLICY_HASH, authPolicy: auth,
      snapshot: async () => tree, check: async () => report, testModeName: 'unit',
      test: async () => ({
        tool: 'node-test', mode: 'unit', status: 'pass', exitCode: 0, durationMs: 1, command: 'node --test',
        stdout: '', stderr: '', execution: { status: 'success' },
      }),
    };
    return runWorkGate(options);
  };
  const created = createWork({
    title: 'Add flag', kind: 'change', ownerId: 'ana',
    binding: { ownership: 'vega', worktreeRoot: repo, branch: 'topic', baseRef: 'main', baseSha: a },
  }, 'task-1', now);
  const start = reconcile(created, { worktreeExists: true, branchHeadSha: c, remote: { available: true } }, now).item;
  const failed = applyGate(start, await gate(start), now);
  const signedAt = new Date().toISOString();
  const approved = appendTaskException(failed, exceptionTargetId(target), {
    signedBy: 'root-r', reason: 'Narrowed upstream.', proof: 'synthetic proof',
    expiresAt: new Date(Date.parse(signedAt) + 3_600_000).toISOString(),
  }, auth, signedAt);
  const checked = applyGate(approved, await gate(approved), new Date().toISOString());
  assert.equal(checked.stage, 'checks-passed');
  const { exception } = checked.gate;
  assert.ok(exception);
  const record = await recordVerdict(join(root, 'verdicts.json'), {
    prRef: 'work:task-1', ownerId: 'ana', verifierId: 'vic', decision: 'pass', summary: 'reviewed',
    liveEvidence: ['synthetic'], gateSummary: checked.gate.summary, gateLoosening: [], exception,
    baseSha: a, headSha: c, policyHash: POLICY_HASH,
    patchId: await computeGitPatchId(repo, a, c), deltaFingerprint: await computeDeltaFingerprint(repo, a, c),
  }, auth);
  const item = applyVerdict(checked, record, new Date().toISOString());

  const observe = async (trunkRef: string, executor?: WorkExecutor) => {
    const seen = await observeWork({
      item, trunkRef, ledgerRecord: record, currentPolicyHash: POLICY_HASH, authPolicy: auth, env, skipRemote: true,
      ...(executor === undefined ? {} : { executor }),
    });
    return { seen, stage: reconcile(item, seen, new Date().toISOString()).item.stage };
  };
  return { a, b, c, git, commit, observe };
}

async function invalid(observed: Promise<{ seen: Awaited<ReturnType<typeof observeWork>>; stage: string }>, label: string, reason = UNPROVEN) {
  const { seen, stage } = await observed;
  assert.equal(seen.verdictValid?.valid, false, label);
  assert.match(seen.verdictValid?.reason ?? '', reason, label);
  assert.equal(stage, 'in-progress', label);
}

test('an unchanged comparison keeps the exception review, also when the base gains unrelated commits', async (t) => {
  const { git, commit, observe } = await scenario(t);
  const unchanged = await observe('main');
  assert.equal(unchanged.seen.verdictValid?.valid, true);
  assert.equal(unchanged.stage, 'review-passed');
  git('checkout', '-q', 'main');
  commit('unrelated');
  git('checkout', '-q', 'topic');
  const advanced = await observe('main');
  assert.equal(advanced.seen.verdictValid?.valid, true);
  assert.equal(advanced.stage, 'review-passed');
});

test('a bound base that moves the merge base invalidates the review without a head change', async (t) => {
  const { a, b, c, git, observe } = await scenario(t);
  git('update-ref', 'refs/heads/release', a);
  git('update-ref', 'refs/heads/main', b);
  const { seen } = await observe('main');
  assert.equal(seen.branchHeadSha, c);
  assert.equal(seen.headIsAncestorOfTrunk, false);
  await invalid(observe('main'), 'base advanced');
  await invalid(observe('release'), 'other trunk at the old base');
});

test('a missing bound base is invalid and neither HEAD nor another trunk replaces it', async (t) => {
  const { a, git, observe } = await scenario(t);
  git('update-ref', 'refs/heads/release', a);
  git('update-ref', '-d', 'refs/heads/main');
  await invalid(observe('release'), 'other trunk');
  await invalid(observe('HEAD'), 'own head');
  assert.equal((await observe('HEAD')).seen.headIsAncestorOfTrunk, undefined);
});

test('an unusable merge base answer invalidates the review', async (t) => {
  const { a, b, observe } = await scenario(t);
  const answer = { exitCode: 0, signal: null, timedOut: false, stdout: `${a}\n`, stderr: '', durationMs: 1 };
  const cases: Readonly<Record<string, Partial<Omit<typeof answer, 'signal'>> & { signal?: NodeJS.Signals; stdoutTruncated?: boolean }>> = {
    error: { exitCode: 128 },
    timeout: { timedOut: true },
    signal: { signal: 'SIGKILL' },
    truncated: { stdoutTruncated: true },
    ambiguous: { stderr: "warning: refname 'main' is ambiguous.\n" },
    multiple: { stdout: `${a}\n${b}\n` },
    empty: { stdout: '' },
    garbage: { stdout: 'main\n' },
  };
  const replacing = (change: (typeof cases)[string]): WorkExecutor => async (command, args, options) => {
    if (command !== 'git' || !args.includes('--all')) return defaultWorkExecutor(command, args, options);
    const result = { ...answer, ...change };
    return { ...result, stdout: Buffer.from(result.stdout), stderr: Buffer.from(result.stderr) };
  };
  assert.equal((await observe('main', replacing({}))).seen.verdictValid?.valid, true);
  for (const [label, change] of Object.entries(cases)) await invalid(observe('main', replacing(change)), label);
  await invalid(observe('main', async (command, args, options) => {
    if (args.includes('--all')) throw new Error('spawn failed');
    return defaultWorkExecutor(command, args, options);
  }), 'throws', /could not prove the verdict carry/);
});

test('a real trunk that contains the head still records the merge', async (t) => {
  const { c, git, observe } = await scenario(t);
  git('update-ref', 'refs/heads/main', c);
  const { seen, stage } = await observe('main');
  assert.equal(seen.headIsAncestorOfTrunk, true);
  assert.equal(seen.verdictValid?.valid, false);
  assert.equal(stage, 'merged');
});
