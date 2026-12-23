import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { test } from 'node:test';
import { hermeticGitEnv, initCommittedGitRepo, runCliInProcess } from './cli-test-runner.test.fixture.js';
import type { PreparedMissionRun } from './runners/mission.js';

test('mission gate preserves the missing JavaScript integration diagnostic', async (t) => {
  const result = await runMissingMissionTest(t, 'integration', true);
  assert.equal(result.code, 1);
  const report = JSON.parse(result.stdout) as { readonly checks: readonly {
    readonly id: string; readonly exitCode?: number; readonly stdout?: string; readonly stderr?: string;
  }[] };
  const check = report.checks.find(({ id }) => id === 'test');
  assert.ok(check);
  assert.equal(check.exitCode, 1);
  assert.equal(check.stdout, '');
  assert.match(check.stderr ?? '', /No test command for mode "integration"/);
});

test('mission gate preserves the missing generic unit diagnostic', async (t) => {
  const result = await runMissingMissionTest(t, 'unit', false);
  assert.equal(result.code, 1);
  const report = JSON.parse(result.stdout) as { readonly checks: readonly {
    readonly id: string; readonly exitCode?: number; readonly stdout?: string; readonly stderr?: string;
  }[] };
  const check = report.checks.find(({ id }) => id === 'test');
  assert.ok(check);
  assert.equal(check.exitCode, 1);
  assert.equal(check.stdout, '');
  assert.match(check.stderr ?? '', /No test command for mode "unit"/);
});

async function runMissingMissionTest(t: import('node:test').TestContext, mode: 'integration' | 'unit', javascript: boolean) {
  const root = mkdtempSync(join(tmpdir(), 'svega-missing-mission-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cwd = join(root, 'repo');
  const home = join(root, 'home');
  mkdirSync(cwd);
  mkdirSync(home);
  mkdirSync(join(home, '.claude'));
  mkdirSync(join(home, '.codex'));
  initCommittedGitRepo(
    cwd,
    javascript ? { 'package.json': JSON.stringify({ type: 'commonjs' }) } : { 'README.md': 'Generic fixture.\n' },
    'Prepare missing test fixture',
  );
  const options = ['--cwd', cwd, '--home', home, '--json'];
  const env = {
    ...hermeticGitEnv,
    PATH: [dirname(process.execPath), process.env.PATH].filter(Boolean).join(delimiter),
    SVEGA_CACHE_DIR: join(root, 'cache'),
  };
  const invoke = (...args: string[]) => runCliInProcess(args, { cwd, env });
  const prepared = await invoke('mission', 'prepare', '--prompt', 'Verify missing tests', '--test-mode', mode, ...options);
  assert.equal(prepared.code, 0, prepared.stderr || prepared.stdout);
  const plan: PreparedMissionRun = JSON.parse(prepared.stdout);
  const job = plan.jobs[0];
  assert.ok(job);
  return invoke('mission', 'gate', plan.runId, job.jobId, ...options);
}
