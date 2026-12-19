import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import type { PreparedMissionRun } from './runners/mission.js';
import type { TestRunResult, WorkItem } from './types.js';
import { makeFixture, type RepoFixture } from './work-cli.test.fixture.js';

async function registerModes(fx: RepoFixture, tests: Record<string, { command: string }>) {
  const pack = join(fx.root, 'timings-pack');
  mkdirSync(pack);
  writeFileSync(join(pack, 'svega-pack.json'), JSON.stringify({
    version: 1, id: 'timings', name: 'timings', scope: 'project', tests,
  }));
  const added = await fx.run(['pack', 'add', pack]);
  assert.equal(added.code, 0, added.stderr);
  return pack;
}

function timings(path: string) {
  return readFileSync(path, 'utf8').trimEnd().split('\n').map((line) => JSON.parse(line) as {
    timestamp: string; mode: string; status: string; durationMs: number; worktreeId: string;
  });
}

const passingTest = "import test from 'node:test'; test('passes', () => {});";

test('standalone and task tests append private timings in one repository cache', async (t) => {
  const fx = makeFixture(t, {
    'package.json': '{"type":"module"}',
    'app.js': 'export const value = 1;\n',
    'pass.test.mjs': passingTest,
    'fixture.test.mjs': `import test from 'node:test';
import assert from 'node:assert/strict';
import { value } from './app.js';
test('keep this output private', () => assert.equal(value, 2));`,
  });
  const pack = await registerModes(fx, { behavior: { command: 'node --test fixture.test.mjs' } });
  assert.equal((await fx.run(['trust', 'add-source', pack])).code, 0);
  const path = join(fx.stateDir(), 'test-timings.jsonl');
  const started = Date.now();
  assert.equal((await fx.run(['test', '--mode', 'behavior'])).code, 1);
  assert.equal((await fx.run(['test', '--mode', 'unit', '--file', 'pass.test.mjs'])).code, 0);
  assert.equal(statSync(path).mode & 0o777, 0o600);

  const added = await fx.run(['task', 'add', 'Timing evidence', '--change', '--owner', 'ana', '--json']);
  assert.equal(added.code, 0, added.stderr);
  const { item } = JSON.parse(added.stdout) as { item: WorkItem };
  const worktree = item.binding.worktreeRoot;
  const target = join(worktree, 'app.js');
  writeFileSync(target, 'export const value = 0;\n');
  fx.git(worktree, 'add', 'app.js');
  fx.git(worktree, 'commit', '-m', 'change value');
  const failed = await fx.run(['work', 'run-checks', item.id, '--test-mode', 'behavior', '--json']);
  assert.equal(failed.code, 1, failed.stderr);
  assert.match(failed.stdout, /test:behavior \(exit 1\)/);

  const source = 'export const value = 2;\n';
  writeFileSync(target, source);
  fx.git(worktree, 'add', 'app.js');
  fx.git(worktree, 'commit', '-m', 'fix value');
  const checked = await fx.run(['task', 'run-checks', item.id, '--test-mode', 'behavior', '--json']);
  assert.equal(checked.code, 0, checked.stdout + checked.stderr);

  const rows = timings(path);
  assert.deepEqual(rows.map(({ mode, status }) => [mode, status]), [
    ['behavior', 'fail'], ['unit', 'pass'], ['behavior', 'fail'], ['behavior', 'pass'],
  ]);
  assert.equal(rows[0]?.worktreeId, rows[1]?.worktreeId);
  assert.notEqual(rows[0]?.worktreeId, rows[2]?.worktreeId);
  assert.equal(rows[2]?.worktreeId, rows[3]?.worktreeId);
  for (const row of rows) {
    assert.deepEqual(Object.keys(row).sort(), ['durationMs', 'mode', 'status', 'timestamp', 'worktreeId']);
    assert.match(row.worktreeId, /^[0-9a-f]{12}$/);
    assert.ok(Number.isFinite(row.durationMs) && row.durationMs >= 0);
    const at = Date.parse(row.timestamp);
    assert.ok(at >= started && at <= Date.now());
    assert.equal(row.timestamp, new Date(at).toISOString());
  }

  rmSync(path);
  chmodSync(target, 0o600);
  symlinkSync(target, path);
  const blocked = await fx.run(['test', '--mode', 'behavior'], { cwd: worktree });
  assert.equal(blocked.code, 0, blocked.stderr);
  assert.equal(readFileSync(target, 'utf8'), source);
  assert.equal(fx.git(worktree, 'status', '--porcelain'), '');
  assert.equal(fx.git(fx.repo, 'status', '--porcelain'), '');
});

test('timings require parsed test counts and retain reported failures on exit zero', async (t) => {
  const fx = makeFixture(t, {
    'package.json': '{"type":"module"}',
    'pass.test.mjs': passingTest,
    'skip.test.mjs': "import test from 'node:test'; test.skip('skip', () => {});",
    'failure.test.mjs': "import test from 'node:test'; test('fails', () => { throw new Error('fixture failure'); });",
    'probe.mjs': "process.stdout.write('probe completed');",
    'report-failure.mjs': `import { spawnSync } from 'node:child_process';
spawnSync(process.execPath, ['--test', 'failure.test.mjs'], { stdio: 'inherit' });`,
  });
  const pack = await registerModes(fx, {
    behavior: { command: 'node --test pass.test.mjs' },
    skipped: { command: 'node --test skip.test.mjs' },
    probe: { command: 'node probe.mjs' },
    'dot-pass': { command: 'node --test --test-reporter=dot pass.test.mjs' },
    'dot-fail': { command: 'node --test --test-reporter=dot failure.test.mjs' },
    'missing-command': { command: 'svega-fixture-nonexistent-test-command' },
    failure: { command: 'node report-failure.mjs' },
  });
  const path = join(fx.stateDir(), 'test-timings.jsonl');
  const run = (mode: string, ...flags: string[]) => fx.run(['test', '--mode', mode, '--json', ...flags]);
  const refused = await run('behavior');
  assert.equal(refused.code, 1);
  assert.match(refused.stdout + refused.stderr, /trust/i);
  assert.equal((await fx.run(['trust', 'add-source', pack])).code, 0);
  assert.equal((await run('behavior', '--dry-run')).code, 0);
  assert.equal((await run('missing')).code, 1);
  for (const result of [await run('skipped'), await run('behavior', '--affected', '--base', 'HEAD')]) {
    assert.equal(result.code, 0, result.stderr);
    assert.equal((JSON.parse(result.stdout) as TestRunResult).execution?.status, 'skipped');
  }
  for (const [mode, code] of [['probe', 0], ['dot-pass', 0], ['dot-fail', 1], ['missing-command', 127]] as const) {
    const result = await run(mode);
    assert.equal(result.code, code, result.stderr);
  }
  assert.equal(existsSync(path), false);

  const failure = await run('failure');
  assert.equal(failure.code, 0, failure.stderr);
  const report = JSON.parse(failure.stdout) as TestRunResult;
  assert.equal(report.status, 'pass');
  assert.equal(report.execution?.status, 'failure');
  assert.deepEqual(timings(path).map(({ mode, status }) => [mode, status]), [['failure', 'fail']]);
});

test('a directory at the timing path leaves the test verdict unchanged', async (t) => {
  const fx = makeFixture(t, { 'package.json': '{}', 'pass.test.mjs': passingTest });
  const path = join(fx.stateDir(), 'test-timings.jsonl');
  mkdirSync(path, { recursive: true });
  const result = await fx.run(['test', '--mode', 'unit', '--json']);
  assert.equal(result.code, 0, result.stderr);
  const report = JSON.parse(result.stdout) as TestRunResult;
  assert.equal(report.status, 'pass');
  assert.equal(report.execution?.status, 'success');
  assert.ok(statSync(path).isDirectory());
});

test('redirected evidence cannot create a timing file inside another repository', async (t) => {
  const fx = makeFixture(t, { 'package.json': '{}', 'pass.test.mjs': passingTest });
  const other = makeFixture(t);
  mkdirSync(fx.cacheDir, { recursive: true });
  symlinkSync(other.repo, join(fx.cacheDir, 'repos'));
  const result = await fx.run(['test', '--mode', 'unit', '--json']);
  assert.equal(result.code, 0, result.stderr);
  assert.equal(other.git(other.repo, 'status', '--porcelain'), '');
});

test('mission tests do not contribute standalone test timings', async (t) => {
  const fx = makeFixture(t, { 'package.json': '{}', 'pass.test.mjs': passingTest });
  mkdirSync(join(fx.home, '.claude'));
  mkdirSync(join(fx.home, '.codex'));
  const prepared = await fx.run(['mission', 'prepare', '--prompt', 'Verify tests', '--test-mode', 'unit', '--json']);
  assert.equal(prepared.code, 0, prepared.stderr);
  const plan = JSON.parse(prepared.stdout) as PreparedMissionRun;
  const job = plan.jobs[0];
  assert.ok(job);
  const gate = await fx.run(['mission', 'gate', plan.runId, job.jobId, '--json']);
  assert.equal(gate.code, 0, gate.stderr || gate.stdout);
  assert.match(gate.stdout, /ok 1 - passes/);
  assert.equal(existsSync(join(fx.stateDir(), 'test-timings.jsonl')), false);
});
