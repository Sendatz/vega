import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { copyTemplateDirSync } from '../core/cache.js';
import { tryCommitAllLooseSync } from '../core/git.js';
import { tryExecFixtureGitSync as tryExecGitSyncInProcess } from '../core/git-operations.test.fixture.js';
import { exceptionTargetId } from '../core/task-exception-target.js';
import { computeDeltaFingerprint, computeGitPatchId, recordVerdict } from '../core/verdict-ledger.js';
import { appendTaskException } from '../core/work-exception.js';
import { applyGate, applyVerdict, createWork, reconcile } from '../core/work.js';
import type { ExceptionTarget, GateReport, VerdictAuthPolicy, WorkItem } from '../types.js';
import { observeWork, runWorkGate, type RunWorkGateOptions, type WorkExecutor } from './work.js';

export const POLICY_HASH = 'e'.repeat(64);
export const UNPROVEN = /comparison base/;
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
    PATH: process.env.PATH, HOME: tplRoot, GIT_CONFIG_NOSYSTEM: '1', GIT_ATTR_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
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

export async function scenario(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'svega-exception-base-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, 'repo ü');
  const tpl = getWorkExcBaseTemplate();
  copyTemplateDirSync(tpl.repoDir, repo);
  const env = {
    PATH: process.env.PATH, HOME: root, GIT_CONFIG_NOSYSTEM: '1', GIT_ATTR_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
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

export async function invalid(observed: Promise<{ seen: Awaited<ReturnType<typeof observeWork>>; stage: string }>, label: string, reason = UNPROVEN) {
  const { seen, stage } = await observed;
  assert.equal(seen.verdictValid?.valid, false, label);
  assert.match(seen.verdictValid?.reason ?? '', reason, label);
  assert.equal(stage, 'in-progress', label);
}
