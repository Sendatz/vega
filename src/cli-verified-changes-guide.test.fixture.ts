import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { delimiter, dirname, join } from 'node:path';
import type { TestContext } from 'node:test';
import { inProcessCliWorkExecutor, initCommittedGitRepo, runCliInProcess } from './cli-test-runner.test.fixture.js';
import { ensureDir, resolveCacheRoot } from './core/cache.js';
import { execGit, tryCommitAllLooseSync, tryExecGitSyncInProcess } from './core/git.js';
import { immediateWorkExecResult, markImmediateWorkExecutor } from './runners/work.js';

export interface Hold { readonly id: string; readonly featureId: string; readonly reason: string }

const observeSearch = process.platform === 'win32'
  ? `node -e "require('node:fs').copyFileSync(process.env.SVEGA_REPO_ROOT+'/search.json',process.env.SVEGA_OBSERVED_JSON)"`
  : 'cp "$SVEGA_REPO_ROOT/search.json" "$SVEGA_OBSERVED_JSON"';

const workExecutor = markImmediateWorkExecutor((command, args, options) => {
  if (command !== 'gh') return inProcessCliWorkExecutor(command, args, options);
  const reply = {
    'pr view': options.env.PR_DATA,
    'repo view': '{"nameWithOwner":"test/repo"}',
    'api --paginate': options.env.RUNS,
    'api graphql': '{"data":{"viewer":{"login":"admin"},"repository":{"nameWithOwner":"test/repo","viewerCanAdminister":true}}}',
  }[args.slice(0, 2).join(' ')];
  return immediateWorkExecResult({
    exitCode: reply ? 0 : 1, signal: null, timedOut: false, durationMs: 0,
    stdout: Buffer.from(reply ?? ''), stderr: Buffer.alloc(0),
  });
});

export async function watchFixture(t: TestContext) {
  const cache = resolveCacheRoot();
  await ensureDir(cache);
  const dir = mkdtempSync(join(cache, 'verified-guide-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const cwd = join(dir, 'repo');
  const verify = {
    featureMap: [{ id: 'search', driverId: 'read', required: true, coveredFiles: ['search.json'] }],
    drivers: [{ id: 'read', kind: 'cli', envTemplate: { SVEGA_EXPECTED_JSON: '{"hits":0}' }, exercise: observeSearch }],
  };
  initCommittedGitRepo(cwd, { '.svega.json': JSON.stringify({ verify }), 'search.json': '{"hits":1}' });
  writeFileSync(join(cwd, 'search.json'), '{"hits":0}');
  const oid = tryCommitAllLooseSync(cwd, { message: 'land search' }) ?? ((await execGit(cwd, ['commit', '-qam', 'land search'])), (await execGit(cwd, ['rev-parse', 'HEAD'])).trim());
  tryExecGitSyncInProcess(cwd, ['remote', 'add', 'origin', 'https://github.com/test/repo.git']) ?? await execGit(cwd, ['remote', 'add', 'origin', 'https://github.com/test/repo.git']);
  const env = {
    HOME: dir, XDG_CONFIG_HOME: join(dir, 'config'), SVEGA_CACHE_DIR: join(dir, 'cache'),
    PATH: [dirname(process.execPath), process.env.PATH ?? ''].filter(Boolean).join(delimiter),
    ...(process.platform === 'win32' ? { ComSpec: process.env.ComSpec, SystemRoot: process.env.SystemRoot } : {}),
  };
  const approved = await runCliInProcess(['trust', 'approve'], { cwd, env });
  assert.equal(approved.status, 0, approved.stderr);
  const merged = { state: 'MERGED', baseRefName: 'main', mergeCommit: { oid }, changedFiles: 1 };
  return (name: string, pr: object | null = merged, checks: Record<string, string> = {}) => {
    const runs = Object.entries(checks).map(([n, conclusion], i) => ({ name: n, conclusion, id: i + 1, head_sha: oid, status: 'completed' }));
    const run = (...args: string[]) => runCliInProcess(['pr', ...args, '--json'], {
      cwd, workExecutor, env: { ...env, SVEGA_CACHE_DIR: join(dir, name), PR_DATA: pr === null ? '' : JSON.stringify(pr), RUNS: JSON.stringify({ total_count: runs.length, check_runs: runs }) },
    });
    const list = async () => {
      const r = await run('list-holds');
      assert.equal(r.status, 0, r.stderr);
      return (JSON.parse(r.stdout) as { holds: Hold[] }).holds;
    };
    return { run, list };
  };
}
