import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { resolveRepoStateDir } from './core/cache.js';
import { defaultWorkStorePath } from './core/work.js';

const execFileAsync = promisify(execFile);
const cli = fileURLToPath(new URL('./cli.js', import.meta.url));
const suppressed = '// eslint-disable-next-line\nexport const value = 2;\n';
const finding = {
  line: 1,
  ruleId: 'eslint-disable-next-line',
  tool: 'suppression',
  message: 'Added a eslint-disable-next-line directive',
  fixHint: 'Fix the underlying issue or narrow the rule for this project.',
};

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

function fixture(t: test.TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'svega-fix-feedback-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, 'repo');
  const home = join(root, 'home');
  for (const dir of [repo, home, join(home, '.claude'), join(home, '.codex')]) mkdirSync(dir);
  git(repo, 'init', '-b', 'main');
  git(repo, 'config', 'user.name', 'Test User');
  git(repo, 'config', 'user.email', 'test@example.com');
  writeFileSync(join(repo, 'value.js'), 'export const value = 1;\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-m', 'init');
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: home,
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_CACHE_HOME: join(home, '.cache'),
    SVEGA_CACHE_DIR: join(root, 'cache'),
  };
  const run = async (...args: string[]) => {
    try {
      const { stdout, stderr } = await execFileAsync(
        process.execPath, [cli, '--cwd', repo, '--home', home, ...args], { cwd: repo, env, timeout: 60_000 },
      );
      return { code: 0, stdout, stderr };
    } catch (error) {
      const failed = error as { code?: number; stdout?: string; stderr?: string };
      return { code: failed.code ?? 1, stdout: failed.stdout ?? '', stderr: failed.stderr ?? '' };
    }
  };
  const commitTaskChange = (content: string) => {
    const commonDir = realpathSync(git(repo, 'rev-parse', '--path-format=absolute', '--git-common-dir'));
    const store = JSON.parse(readFileSync(defaultWorkStorePath(resolveRepoStateDir(commonDir, env)), 'utf8'));
    const worktree = store.items[0].binding.worktreeRoot as string;
    writeFileSync(join(worktree, 'value.js'), content);
    git(worktree, 'commit', '-am', 'change value');
  };
  return { run, commitTaskChange };
}

test('run-checks failure with line findings adds fix feedback between the failure summary and next line', async (t) => {
  const { run, commitTaskChange } = fixture(t);
  assert.equal((await run('task', 'add', 'Change value', '--change', '--owner', 'implementer')).code, 0);
  commitTaskChange(suppressed);

  const text = await run('task', 'run-checks', 'task-1');
  assert.equal(text.code, 1, `${text.stdout}\n${text.stderr}`);
  assert.equal(text.stdout.trimEnd(), [
    'Checks failed for task-1  Change value: suppression: 1 blocking findings',
    'Fix 1 finding:',
    'value.js',
    `  1 [suppression ${finding.ruleId}] ${finding.message} Hint: ${finding.fixHint}`,
    'next: fix suppression: 1 blocking findings, then run svega task run-checks task-1',
  ].join('\n'));

  const json = await run('task', 'run-checks', 'task-1', '--json');
  assert.equal(json.code, 1, `${json.stdout}\n${json.stderr}`);
  const report = JSON.parse(json.stdout);
  assert.deepEqual(report.fixFeedback.files, [{ file: 'value.js', findings: [finding] }]);
  assert.equal(report.fixFeedback.totalFindings, 1);
  assert.deepEqual(report.outcome.failure.failing, ['suppression: 1 blocking findings']);
  assert.equal(report.next, 'fix suppression: 1 blocking findings, then run svega task run-checks task-1');
});

test('run-checks failure with line findings keeps the repro failure', async (t) => {
  const { run, commitTaskChange } = fixture(t);
  assert.equal((await run('task', 'add', 'Fix value', '--bug', '--owner', 'implementer')).code, 0);
  assert.equal((await run('task', 'reproduce', 'task-1', '--', process.execPath, '-e', 'process.exit(1)')).code, 0);
  commitTaskChange(suppressed);

  const result = await run('task', 'run-checks', 'task-1');
  assert.equal(result.code, 1, `${result.stdout}\n${result.stderr}`);
  const lines = result.stdout.trimEnd().split('\n');
  assert.equal(lines[0], 'Checks failed for task-1  Fix value: suppression: 1 blocking findings; repro: exited 1 (expected 0)');
  assert.equal(lines[1], 'Fix 1 finding:');
  assert.equal(
    lines.at(-1),
    'next: fix suppression: 1 blocking findings, repro: exited 1 (expected 0), then run svega task run-checks task-1',
  );
});

test('run-checks failure without line findings prints only the failure and next line', async (t) => {
  const { run, commitTaskChange } = fixture(t);
  assert.equal((await run('task', 'add', 'Fix value', '--bug', '--owner', 'implementer')).code, 0);
  assert.equal((await run('task', 'reproduce', 'task-1', '--', process.execPath, '-e', 'process.exit(1)')).code, 0);
  commitTaskChange('export const value = 2;\n');

  const text = await run('task', 'run-checks', 'task-1');
  assert.equal(text.code, 1, `${text.stdout}\n${text.stderr}`);
  assert.equal(text.stdout.trimEnd(), [
    'Checks failed for task-1  Fix value: repro: exited 1 (expected 0)',
    'next: fix repro: exited 1 (expected 0), then run svega task run-checks task-1',
  ].join('\n'));

  const json = await run('task', 'run-checks', 'task-1', '--json');
  const report = JSON.parse(json.stdout);
  assert.deepEqual(Object.keys(report), ['item', 'outcome', 'next']);
  assert.equal(report.outcome.reason, 'repro: exited 1 (expected 0)');
});

test('mission gate carries the structured check results from the CLI gate verifier', async (t) => {
  const { run } = fixture(t);
  const prepared = await run('mission', 'prepare', '--prompt', 'Change value', '--job-id', 'job-one', '--json');
  assert.equal(prepared.code, 0, `${prepared.stdout}\n${prepared.stderr}`);
  const { runId, jobs } = JSON.parse(prepared.stdout);
  writeFileSync(join(jobs[0].worktreePath, 'value.js'), suppressed);

  const gated = await run('mission', 'gate', runId, 'job-one', '--json');
  assert.equal(gated.code, 1, `${gated.stdout}\n${gated.stderr}`);
  const check = JSON.parse(gated.stdout).checks.find(({ id }: { id: string }) => id === 'check');
  const blocking = check.results.flatMap((result: { blocking: readonly unknown[] }) => result.blocking);
  assert.partialDeepStrictEqual(blocking, [{ ...finding, file: 'value.js' }]);
});
