import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import type { TestContext } from 'node:test';
import { initCommittedGitRepo, runCliInProcess } from './cli-test-runner.test.fixture.js';
import { ensureDir, resolveCacheRoot } from './core/cache.js';
import { execGit, tryCommitAllLooseSync, tryExecGitSyncInProcess } from './core/git.js';

export interface Hold { readonly id: string; readonly featureId: string; readonly reason: string }

const observeSearch = process.platform === 'win32'
  ? `"${process.execPath}" -e "fs.copyFileSync(process.env.SVEGA_REPO_ROOT+'/search.json',process.env.SVEGA_OBSERVED_JSON)"`
  : 'cp "$SVEGA_REPO_ROOT/search.json" "$SVEGA_OBSERVED_JSON"';

const fakeGhScript = `const { PR_DATA, RUNS } = process.env;
const replies = {
  'pr view': PR_DATA,
  'repo view': '{"nameWithOwner":"test/repo"}',
  'api --paginate': RUNS,
  'api graphql': '{"data":{"viewer":{"login":"admin"},"repository":{"nameWithOwner":"test/repo","viewerCanAdminister":true}}}',
};
const reply = replies[process.argv.slice(2, 4).join(' ')];
if (reply) process.stdout.write(reply);
else process.exitCode = 1;
`;

function installFakeGh(directory: string): void {
  if (process.platform === 'win32') {
    writeFileSync(join(directory, 'gh.cjs'), fakeGhScript);
    writeFileSync(join(directory, 'gh.cmd'), [
      '@ECHO off', 'SETLOCAL', 'SET "dp0=%~dp0"', 'SET "_prog=node"', '"%_prog%" "%dp0%\\gh.cjs" %*', '',
    ].join('\n'));
    return;
  }
  writeFileSync(join(directory, 'gh'), `#!/bin/sh
case "$1 $2" in
  'pr view') test -n "$PR_DATA" && printf '%s' "$PR_DATA" ;;
  'repo view') printf '%s' '{"nameWithOwner":"test/repo"}' ;;
  'api --paginate') printf '%s' "$RUNS" ;;
  'api graphql') printf '%s' '{"data":{"viewer":{"login":"admin"},"repository":{"nameWithOwner":"test/repo","viewerCanAdminister":true}}}' ;;
  *) exit 1 ;;
esac
`, { mode: 0o700 });
}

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
  installFakeGh(dir);
  const env = { HOME: dir, XDG_CONFIG_HOME: join(dir, 'config'), SVEGA_CACHE_DIR: join(dir, 'cache'), PATH: [dir, process.env.PATH].join(delimiter) };
  const approved = await runCliInProcess(['trust', 'approve'], { cwd, env });
  assert.equal(approved.status, 0, approved.stderr);
  const merged = { state: 'MERGED', baseRefName: 'main', mergeCommit: { oid }, changedFiles: 1 };
  return (name: string, pr: object | null = merged, checks: Record<string, string> = {}) => {
    const runs = Object.entries(checks).map(([n, conclusion], i) => ({ name: n, conclusion, id: i + 1, head_sha: oid, status: 'completed' }));
    const run = (...args: string[]) => runCliInProcess(['pr', ...args, '--json'], {
      cwd, env: { ...env, SVEGA_CACHE_DIR: join(dir, name), PR_DATA: pr === null ? '' : JSON.stringify(pr), RUNS: JSON.stringify({ total_count: runs.length, check_runs: runs }) },
    });
    const list = async () => {
      const r = await run('list-holds');
      assert.equal(r.status, 0, r.stderr);
      return (JSON.parse(r.stdout) as { holds: Hold[] }).holds;
    };
    return { run, list };
  };
}
