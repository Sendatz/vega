import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { hermeticGitEnv, initCommittedGitRepo, runCliInProcess } from './cli-test-runner.test.fixture.js';
import type { AutomationHold } from './core/automation-hold.js';
import { resolveRepoStateDir } from './core/cache.js';
import { tryCommitAllLooseSync } from './core/git.js';
import { withAmbientEnv } from './core/signing-env.js';
import type { WorkExecutor, WorkExecResult } from './runners/work.js';

export interface WatchReport {
  readonly healthy: boolean;
  readonly mergeCommitSha: string;
  readonly holds: readonly AutomationHold[];
  readonly holdErrors: readonly string[];
  readonly error?: string;
}

function succeeded(value: unknown): WorkExecResult {
  const stdout = Buffer.from(JSON.stringify(value));
  const stderr = Buffer.alloc(0);
  const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
  return {
    exitCode: 0, signal: null, timedOut: false, stdout, stderr,
    stdoutDigest: digest(stdout), stderrDigest: digest(stderr),
    stdoutTruncated: false, stderrTruncated: false, durationMs: 0,
  };
}

function failingLandingGh(mergeCommitSha: string): WorkExecutor {
  return async (command, args) => {
    const call = [command, ...args].join(' ');
    if (call.startsWith('gh pr view 42 ')) {
      return succeeded({ state: 'MERGED', mergeCommit: { oid: mergeCommitSha }, baseRefName: 'main', changedFiles: 1 });
    }
    if (call.startsWith('gh repo view ')) return succeeded({ nameWithOwner: 'acme/widget' });
    if (call.startsWith(`gh api --paginate repos/acme/widget/commits/${mergeCommitSha}/check-runs?`)) {
      return succeeded({
        total_count: 1,
        check_runs: [{ id: 1, head_sha: mergeCommitSha, name: 'build', status: 'completed', conclusion: 'failure', details_url: null }],
      });
    }
    throw new Error(`Unexpected command: ${call}`);
  };
}

const administratorGh: WorkExecutor = async (command, args) => {
  const call = [command, ...args].join(' ');
  if (!call.startsWith('gh api graphql --hostname github.com ')) throw new Error(`Unexpected command: ${call}`);
  return succeeded({ data: { viewer: { login: 'reviewer' }, repository: { nameWithOwner: 'acme/widget', viewerCanAdminister: true } } });
};

const offline: WorkExecutor = async (command, args) => {
  throw new Error(`Unexpected command: ${[command, ...args].join(' ')}`);
};

export function holdReplayFixture(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'svega-hold-replay-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, 'repo');
  const home = join(root, 'home');
  const env: NodeJS.ProcessEnv = {
    ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('SVEGA_'))),
    ...hermeticGitEnv,
    HOME: home, XDG_CONFIG_HOME: join(root, 'config'), XDG_CACHE_HOME: join(root, 'xdg-cache'), SVEGA_CACHE_DIR: join(root, 'cache'),
  };
  initCommittedGitRepo(repo, { 'base.txt': 'base\n' }, 'base');
  appendFileSync(join(repo, '.git', 'config'), '[remote "origin"]\n\turl = https://github.com/acme/widget.git\n');
  const land = (name: string): string => {
    writeFileSync(join(repo, `${name}.txt`), `${name}\n`);
    const sha = withAmbientEnv(env, () => tryCommitAllLooseSync(repo, { message: name }));
    assert.ok(sha !== undefined, `could not commit ${name} in process`);
    return sha;
  };
  const run = (args: readonly string[], workExecutor: WorkExecutor) =>
    runCliInProcess(['--home', home, ...args], { cwd: repo, env, workExecutor });
  const watch = async (mergeCommitSha: string) => {
    const result = await run(
      ['pr', 'watch-post-merge', '42', '--recheck-features', '--record-holds', '--json'], failingLandingGh(mergeCommitSha),
    );
    assert.notEqual(result.stdout, '', result.stderr);
    return { status: result.status, report: JSON.parse(result.stdout) as WatchReport };
  };
  const resolve = (id: string, reason: string) => run(
    ['pr', 'resolve-hold', id, '--by', 'reviewer', '--reason', reason, '--recheck-ref', `sha256:${'e'.repeat(64)}`, '--json'],
    administratorGh,
  );
  const activeIds = async () => {
    const result = await run(['pr', 'list-holds', '--json'], offline);
    assert.equal(result.status, 0, result.stderr);
    return (JSON.parse(result.stdout) as { holds: AutomationHold[] }).holds.map(({ id }) => id);
  };
  const holdDir = join(resolveRepoStateDir(join(repo, '.git'), env), 'automation');
  const stored = (kind: 'holds' | 'resolutions', id: string) => {
    const path = join(holdDir, kind, `${id}.json`);
    return existsSync(path) ? readFileSync(path, 'utf8') : undefined;
  };
  return { land, watch, resolve, activeIds, stored };
}
