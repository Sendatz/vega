import assert from 'node:assert/strict';
import { existsSync, mkdirSync, statSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import type { PreparedMissionRun } from './runners/mission.js';
import { passingTest } from './test-timings.test.fixture.js';
import type { TestRunResult } from './types.js';
import { makeFixture } from './work-cli.test.fixture.js';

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
