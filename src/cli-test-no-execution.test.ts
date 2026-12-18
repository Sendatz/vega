import assert from 'node:assert/strict';
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { makeFixture } from './work-cli.test.fixture.js';

test('built-in unit dry-run previews without running the configured test command', async (t) => {
  const packageJson = JSON.stringify({
    name: 'execution-preview',
    type: 'module',
    scripts: { test: "node -e \"require('node:fs').writeFileSync('test-ran', '1')\"" },
  });
  const fx = makeFixture(t, { 'package.json': packageJson, 'app.js': 'export const value = 1;\n' });
  const preview = await fx.run(['test', '--mode', 'unit', '--dry-run', '--json']);

  assert.equal(preview.code, 0, preview.stderr);
  const previewReport: unknown = JSON.parse(preview.stdout);
  assert.deepEqual(previewReport, {
    mode: 'unit',
    command: 'npm test',
    status: 'dry-run',
    exitCode: 0,
    stdout: '',
    stderr: '',
    scrubbedEnvKeys: [],
    execution: { status: 'not-run' },
    dryRun: true,
  });
  assert.equal(existsSync(join(fx.repo, 'test-ran')), false);
});

test('trust-blocked custom checks report not-run and preserve identity and declared evidence', async (t) => {
  const fx = makeFixture(t, { 'package.json': JSON.stringify({ name: 'blocked-check', type: 'module' }), 'app.js': 'export const value = 1;\n' });
  const marker = join(fx.repo, 'check-ran');
  const exerciseCommand = `node -e "require('node:fs').writeFileSync('${marker}', 'exercise')"`;
  const unspecifiedCommand = `node -e "require('node:fs').writeFileSync('${marker}', 'unspecified')"`;
  const customChecks = [
    { id: 'exercise-check', command: exerciseCommand, evidence: 'exercise' },
    { id: 'unspecified-check', command: unspecifiedCommand },
  ];
  const config = join(fx.repo, '.svega.json');
  writeFileSync(config, JSON.stringify({ checks: customChecks }));
  const blocked = await fx.run(['check', '--base', 'HEAD', '--json']);

  assert.notEqual(blocked.code, 0);
  assert.equal(existsSync(marker), false);
  const blockedReport: { checks?: readonly Record<string, unknown>[]; report?: { checks?: readonly Record<string, unknown>[] } } = JSON.parse(blocked.stdout);
  const checks = blockedReport.checks ?? blockedReport.report?.checks ?? [];
  const exercise = checks.find((check) => check.command === exerciseCommand);
  const unspecified = checks.find((check) => check.command === unspecifiedCommand);

  assert.ok(exercise);
  assert.equal(exercise.tool, 'custom');
  assert.equal(exercise.status, 'error');
  assert.equal(exercise.execution, 'not-run');
  assert.equal(exercise.customCheckId, 'exercise-check');
  assert.equal(exercise.evidence, 'exercise');
  assert.equal(exercise.command, exerciseCommand);
  assert.match(String(exercise.error), /requires trust approval/);
  assert.ok(unspecified);
  assert.equal(unspecified.execution, 'not-run');
  assert.equal(unspecified.customCheckId, 'unspecified-check');
  assert.equal('evidence' in unspecified, false);
  assert.equal(unspecified.command, unspecifiedCommand);
  assert.match(String(unspecified.error), /requires trust approval/);
});
