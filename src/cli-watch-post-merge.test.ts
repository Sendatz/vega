import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const cli = fileURLToPath(new URL('./cli.js', import.meta.url));
const mergeSha = 'a'.repeat(40);
const merged = { state: 'MERGED', mergeCommit: { oid: mergeSha }, baseRefName: 'main' };
const passed = { name: 'build', status: 'completed', conclusion: 'success' };
const projection = '[.check_runs[] | {name, status, conclusion}]';

function setup(t: test.TestContext, pr: object, pages: readonly (readonly object[])[]) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'svega-watch-post-merge-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, 'repo');
  const home = join(root, 'home');
  const bin = join(root, 'bin');
  const ghLog = join(root, 'gh.log');
  for (const dir of [repo, home, bin]) mkdirSync(dir);
  execFileSync('git', ['init', '-b', 'main'], { cwd: repo });
  writeFileSync(join(bin, 'gh'), `#!/usr/bin/env node
const args = process.argv.slice(2);
require('node:fs').appendFileSync(${JSON.stringify(ghLog)}, args.join(' ') + '\\n');
if (args[0] === 'pr') process.stdout.write(${JSON.stringify(JSON.stringify(pr))});
else if (args[0] === 'repo') process.stdout.write(JSON.stringify({ nameWithOwner: 'owner/repo' }));
else {
  const projected = args[args.indexOf('--jq') + 1] === ${JSON.stringify(projection)};
  for (const page of ${JSON.stringify(pages)}) {
    const output = projected ? page.map(({ name, status, conclusion }) => ({ name, status, conclusion })) : page;
    process.stdout.write(JSON.stringify(output) + '\\n');
  }
}
`, { mode: 0o755 });

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: home,
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_CACHE_HOME: join(home, '.cache'),
    SVEGA_CACHE_DIR: join(root, 'cache'),
    PATH: `${bin}${delimiter}${process.env.PATH ?? ''}`,
  };
  const run = async (...args: string[]) => {
    try {
      const { stdout, stderr } = await execFileAsync(
        process.execPath, [cli, '--cwd', repo, '--home', home, 'pr', 'watch-post-merge', ...args], { cwd: repo, env, timeout: 60_000 },
      );
      return { code: 0, stdout, stderr };
    } catch (error) {
      const failed = error as { code?: number; stdout?: string; stderr?: string };
      return { code: failed.code ?? 1, stdout: failed.stdout ?? '', stderr: failed.stderr ?? '' };
    }
  };
  const ghCalls = () => readFileSync(ghLog, 'utf8').trim().split('\n');
  return { run, ghCalls };
}

test('merged PR with passing checks is healthy', async (t) => {
  const watch = setup(t, merged, [[passed]]);

  const result = await watch.run('42', '--json');
  assert.equal(result.code, 0, `${result.stdout}\n${result.stderr}`);
  const report = JSON.parse(result.stdout);
  assert.equal(report.prNumber, 42);
  assert.equal(report.mergeCommitSha, mergeSha);
  assert.equal(report.branch, 'main');
  assert.equal(report.verdict.status, 'healthy');
  assert.deepEqual(watch.ghCalls(), [
    'pr view 42 --json state,mergeCommit,baseRefName',
    'repo view --json nameWithOwner',
    `api --paginate repos/owner/repo/commits/${mergeSha}/check-runs --jq ${projection}`,
  ]);
});

test('merged PR with a failing check recommends a revert', async (t) => {
  const watch = setup(t, merged, [[passed, { name: 'test', status: 'completed', conclusion: 'failure' }]]);

  const result = await watch.run('42', '--json');
  assert.equal(result.code, 1, `${result.stdout}\n${result.stderr}`);
  const { verdict } = JSON.parse(result.stdout);
  assert.equal(verdict.status, 'revert-recommended');
  assert.deepEqual(verdict.revertCommand, ['git', 'revert', '--no-edit', mergeSha]);

  const text = await watch.run('42');
  assert.equal(text.code, 1, `${text.stdout}\n${text.stderr}`);
  assert.match(text.stdout, new RegExp(`^Revert: git revert --no-edit ${mergeSha}$`, 'm'));
});

test('unmerged PR is pending without querying checks', async (t) => {
  const watch = setup(t, { state: 'OPEN', mergeCommit: null, baseRefName: 'main' }, []);

  const result = await watch.run('42', '--json');
  assert.equal(result.code, 0, `${result.stdout}\n${result.stderr}`);
  assert.deepEqual(JSON.parse(result.stdout), {
    prNumber: 42, status: 'pending', summary: 'PR #42 is not merged yet (state: OPEN).',
  });
  assert.equal(watch.ghCalls().length, 1);
});

test('check-run pages are combined and a missing expected check stays pending', async (t) => {
  const watch = setup(t, merged, [[passed], [{ name: 'lint', status: 'completed', conclusion: 'success' }]]);

  const present = await watch.run('42', '--expected-check', 'build', '--expected-check', 'lint', '--json');
  assert.equal(present.code, 0, `${present.stdout}\n${present.stderr}`);
  assert.equal(JSON.parse(present.stdout).verdict.status, 'healthy');

  const missing = await watch.run('42', '--expected-check', 'deploy', '--json');
  assert.equal(missing.code, 0, `${missing.stdout}\n${missing.stderr}`);
  assert.equal(JSON.parse(missing.stdout).verdict.status, 'pending');
});

test('large check-run bodies are projected away across pages', async (t) => {
  const checks = Array.from({ length: 31 }, (_, index) => ({
    ...passed, name: `check-${index}`, output: { summary: 'x'.repeat(40 * 1024) },
  }));
  const watch = setup(t, merged, [checks.slice(0, 30), checks.slice(30)]);

  const result = await watch.run('42', '--json');
  assert.equal(result.code, 0, `${result.stdout}\n${result.stderr}`);
  assert.equal(JSON.parse(result.stdout).verdict.status, 'healthy');
});

test('release-only failure is investigate-release without a revert command', async (t) => {
  const watch = setup(t, merged, [[passed, { name: 'publish', status: 'completed', conclusion: 'failure' }]]);

  const result = await watch.run('42', '--expected-check', 'build', '--release-check', 'publish', '--json');
  assert.equal(result.code, 1, `${result.stdout}\n${result.stderr}`);
  const { verdict } = JSON.parse(result.stdout);
  assert.equal(verdict.status, 'investigate-release');
  assert.deepEqual(verdict.failedChecks, ['publish']);
  assert.equal(verdict.revertBranch, undefined);
  assert.equal(verdict.revertCommand, undefined);
  const text = await watch.run('42', '--release-check', 'publish');
  assert.equal(text.code, 1);
  assert.doesNotMatch(text.stdout, /Revert:/);
});

test('mixed failures keep the revert recommendation and absent release check is not required', async (t) => {
  const mixed = setup(t, merged, [[{ ...passed, conclusion: 'failure' }, { name: 'publish', status: 'completed', conclusion: 'failure' }]]);
  const failed = await mixed.run('42', '--expected-check', 'build', '--release-check', 'publish', '--json');
  assert.equal(failed.code, 1);
  assert.equal(JSON.parse(failed.stdout).verdict.status, 'revert-recommended');

  const absent = setup(t, merged, [[passed]]);
  const ok = await absent.run('42', '--expected-check', 'build', '--release-check', 'publish', '--json');
  assert.equal(ok.code, 0, `${ok.stdout}\n${ok.stderr}`);
  assert.equal(JSON.parse(ok.stdout).verdict.status, 'healthy');
});

test('repeated release-check flags are accepted and overlap with expected checks is rejected', async (t) => {
  const watch = setup(t, merged, [[passed, { name: 'publish', status: 'completed', conclusion: 'failure' }, { name: 'npm', status: 'completed', conclusion: 'failure' }]]);
  const repeated = await watch.run('42', '--release-check', 'publish', '--release-check', 'npm', '--json');
  assert.equal(JSON.parse(repeated.stdout).verdict.status, 'investigate-release');

  const overlap = await watch.run('42', '--expected-check', 'build', '--release-check', 'build', '--json');
  assert.notEqual(overlap.code, 0);
  assert.match(overlap.stderr, /--release-check must not repeat --expected-check: build/);
});
