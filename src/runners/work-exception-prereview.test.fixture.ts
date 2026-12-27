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
import { appendTaskException } from '../core/work-exception.js';
import { applyGate, createWork, nextAction, reconcile } from '../core/work.js';
import type { ExceptionTarget, GateReport, VerdictAuthPolicy, WorkEvent, WorkItem, WorkObservation, WorkRemoteObservation } from '../types.js';
import { defaultWorkExecutor, observeWork, runWorkGate, type RunWorkGateOptions, type WorkExecutor } from './work.js';

export const POLICY_HASH = 'e'.repeat(64);
export const NOTE = 'The policy exception comparison base could not be proven. Run new checks.';
const auth: VerdictAuthPolicy = { rootSigningKey: 'synthetic-root-key', authorizedRoots: ['root-r'] };

const GIT_IDENTITY = {
  GIT_CONFIG_NOSYSTEM: '1', GIT_ATTR_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_AUTHOR_NAME: 'ana', GIT_AUTHOR_EMAIL: 'ana@example.invalid',
  GIT_COMMITTER_NAME: 'ana', GIT_COMMITTER_EMAIL: 'ana@example.invalid',
};

function runGit(cwd: string, env: NodeJS.ProcessEnv, args: string[]): string {
  return (tryExecGitSyncInProcess(cwd, args, env) ?? execFileSync('git', args, { cwd, env, encoding: 'utf8' })).trim();
}

function commitFile(repo: string, env: NodeJS.ProcessEnv, name: string): string {
  writeFileSync(join(repo, name), `${name}\n`);
  const fast = tryCommitAllLooseSync(repo, { message: name, authorName: 'ana', authorEmail: 'ana@example.invalid' });
  if (fast !== undefined) return fast;
  runGit(repo, env, ['add', name]);
  runGit(repo, env, ['commit', '-qm', name]);
  return runGit(repo, env, ['rev-parse', 'HEAD']);
}

let cachedTemplate: { readonly repoDir: string; readonly a: string; readonly b: string; readonly c: string; readonly tree: string } | undefined;

function template() {
  if (cachedTemplate !== undefined) return cachedTemplate;
  const tplRoot = realpathSync(mkdtempSync(join(tmpdir(), 'svega-exc-prereview-tpl-')));
  process.once('exit', () => {
    try { rmSync(tplRoot, { recursive: true, force: true }); } catch {}
  });
  const repoDir = join(tplRoot, 'repo');
  const env = { PATH: process.env.PATH, HOME: tplRoot, ...GIT_IDENTITY };
  if (tryExecGitSyncInProcess(tplRoot, ['init', '--template=', '-q', '-b', 'main', repoDir], env) === undefined) {
    execFileSync('git', ['init', '--template=', '-q', '-b', 'main', repoDir], { env });
  }
  const a = commitFile(repoDir, env, 'a');
  runGit(repoDir, env, ['checkout', '-qb', 'topic']);
  const b = commitFile(repoDir, env, 'b.ts');
  const c = commitFile(repoDir, env, 'c');
  cachedTemplate = { repoDir, a, b, c, tree: runGit(repoDir, env, ['rev-parse', `${c}^{tree}`]) };
  return cachedTemplate;
}

export interface BuiltPrereviewScenario {
  readonly a: string;
  readonly b: string;
  readonly c: string;
  readonly root: string;
  readonly git: (...args: string[]) => string;
  readonly commit: (name: string) => string;
  readonly checked: WorkItem;
  readonly ordinary: WorkItem;
  readonly expiresAt: string;
  readonly observe: (
    item: WorkItem,
    options?: { trunkRef?: string; executor?: WorkExecutor; remote?: WorkRemoteObservation; at?: string },
  ) => Promise<{
    readonly seen: WorkObservation;
    readonly result: { readonly item: WorkItem; readonly changes: readonly WorkEvent[] };
    readonly at: string;
    readonly proofs: readonly string[];
  }>;
}

export async function scenario(t: TestContext): Promise<BuiltPrereviewScenario> {
  const root = mkdtempSync(join(tmpdir(), 'svega-exception-prereview-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, 'repo ü dir');
  const tpl = template();
  copyTemplateDirSync(tpl.repoDir, repo);
  const env = { PATH: process.env.PATH, HOME: root, ...GIT_IDENTITY };
  const git = (...args: string[]) => runGit(repo, env, args);
  const commit = (name: string) => commitFile(repo, env, name);
  const { a, c, tree } = tpl;

  const now = new Date().toISOString();
  const target: ExceptionTarget = {
    taskId: 'task-1', ownerId: 'ana', baseSha: a, headSha: c, treeSha: tree, policyHash: POLICY_HASH,
    ruleId: 'ts/no-non-null-assertion', file: 'b.ts', line: 1, column: 1,
  };
  const report = (status: 'pass' | 'fail'): GateReport => ({
    stack: 'node-ts', worktreeRoot: repo, baseSha: a, status, totalDurationMs: 2,
    checks: [
      { tool: 'tsc', mode: 'baseline-fingerprint', status: 'pass', command: 'tsc', durationMs: 1, blocking: [], suppressedBaselineCount: 0 },
      {
        tool: 'policy', mode: 'baseline-fingerprint', status, command: 'svega TypeScript policy audit', durationMs: 1, suppressedBaselineCount: 0,
        blocking: status === 'pass' ? [] : [{
          tool: 'policy', ruleId: target.ruleId, file: target.file, line: 1, column: 1, severity: 'error', message: 'Check for null.',
        }],
      },
    ],
  });
  const gate = (item: WorkItem, status: 'pass' | 'fail') => {
    const options: RunWorkGateOptions = {
      item, headSha: c, baseSha: a, policyHash: POLICY_HASH, authPolicy: auth,
      snapshot: async () => tree, check: async () => report(status), testModeName: 'unit',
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
  const failed = applyGate(start, await gate(start, 'fail'), now);
  const signedAt = new Date().toISOString();
  const expiresAt = new Date(Date.parse(signedAt) + 3_600_000).toISOString();
  const approved = appendTaskException(failed, exceptionTargetId(target), {
    signedBy: 'root-r', reason: 'Narrowed upstream.', proof: 'synthetic proof', expiresAt,
  }, auth, signedAt);
  const checked = applyGate(approved, await gate(approved, 'fail'), new Date().toISOString());
  assert.equal(checked.stage, 'checks-passed');
  assert.ok(checked.stage === 'checks-passed' && checked.gate.exception);
  const ordinary = applyGate(start, await gate(start, 'pass'), new Date().toISOString());
  assert.equal(ordinary.stage, 'checks-passed');

  const observe = async (
    item: WorkItem,
    options: { trunkRef?: string; executor?: WorkExecutor; remote?: WorkRemoteObservation; at?: string } = {},
  ): Promise<{
    readonly seen: WorkObservation;
    readonly result: { readonly item: WorkItem; readonly changes: readonly WorkEvent[] };
    readonly at: string;
    readonly proofs: readonly string[];
  }> => {
    const calls: string[] = [];
    const executor = options.executor ?? defaultWorkExecutor;
    const seen = await observeWork({
      item, trunkRef: options.trunkRef ?? 'main', env, skipRemote: true,
      executor: (command, args, executorOptions) => {
        calls.push(args.join(' '));
        return executor(command, args, executorOptions);
      },
    });
    const observed = options.remote === undefined ? seen : { ...seen, remote: options.remote };
    const at = options.at ?? new Date().toISOString();
    const result = reconcile(item, observed, at);
    return { seen: observed, result, at, proofs: calls.filter((call) => call.startsWith('merge-base --all')) };
  };
  const checkedItem: WorkItem = checked;
  const ordinaryItem: WorkItem = ordinary;
  return { a, b: tpl.b, c, root, git, commit, checked: checkedItem, ordinary: ordinaryItem, expiresAt, observe };
}

export function next(item: WorkItem, seen: Parameters<typeof nextAction>[1], root: string) {
  return nextAction(item, seen, { svegaRoot: root });
}
