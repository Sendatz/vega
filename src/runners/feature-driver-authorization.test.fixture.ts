import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { TestContext } from 'node:test';
import type { VerifyDriverSpec } from '../types.js';
import type { FeatureDriverOptions, FeatureDriverReport } from './feature-driver.js';
import { fastReadinessClock, fastTeardownCommand, featureDriverFixture, fixtureCommand } from './feature-driver.test.fixture.js';

export const foregroundServiceCommands = process.platform === 'win32'
  ? {
      s: fixtureCommand('serve'),
      diagnose: fixtureCommand('probe'),
      teardown: fastTeardownCommand,
    }
  : {
      s: "exec sh -c ': > \"$SVEGA_TMP_DIR/rdy\"; exec sleep 30' s",
      diagnose: 'i=0; while [ ! -f "$SVEGA_TMP_DIR/rdy" ] && [ "$i" -lt 100 ]; do sleep 0.02; i=$((i+1)); done; test -f "$SVEGA_TMP_DIR/rdy"',
      teardown: 'test -f "$SVEGA_TMP_DIR/rdy"',
    };

const savedGitEnv = new Map<string, string | undefined>();

export function enterFeatureDriverGitEnv(): void {
  savedGitEnv.clear();
  for (const name of Object.keys(process.env)) {
    if (name.startsWith('GIT_')) {
      savedGitEnv.set(name, process.env[name]);
      delete process.env[name];
    }
  }
  for (const [k, v] of [
    ['GIT_CONFIG_GLOBAL', '/dev/null'],
    ['GIT_CONFIG_NOSYSTEM', '1'],
    ['GIT_ATTR_NOSYSTEM', '1'],
  ] as const) {
    if (!savedGitEnv.has(k)) savedGitEnv.set(k, process.env[k]);
    process.env[k] = v;
  }
}

export function leaveFeatureDriverGitEnv(): void {
  if (savedGitEnv.size === 0) return;
  for (const name of Object.keys(process.env)) {
    if (name.startsWith('GIT_') && !savedGitEnv.has(name)) delete process.env[name];
  }
  for (const [k, v] of savedGitEnv) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  savedGitEnv.clear();
}

export const touch = 'touch "$MARKER"';
export const entry = { id: 'f', coveredFiles: ['src/old'], driverId: 'd', required: true };
export const retry = { ...entry, scenario: 'retries five times' };
export const unauthorized = 'Driver d is not authorized by trust policy.';

export async function setup(t: TestContext) {
  const fixture = await featureDriverFixture(t);
  const marker = join(dirname(fixture.repoRoot), 'launched');
  const driver: VerifyDriverSpec = {
    id: 'd', kind: 'cli', timeoutMs: 10_000, exercise: `${touch}; ${fixtureCommand('cli')}`, envTemplate: { MARKER: marker },
  };
  const options: FeatureDriverOptions = {
    ...fixture, featureMap: [entry], drivers: [driver], expected: { f: '{"answer":"42"}' },
    authorization: { trust: 'trusted', approvedDriverIds: ['d'] }, readinessClock: fastReadinessClock,
  };
  return { options, marker, driver };
}

export async function baseline(t: TestContext) {
  const { options, marker } = await setup(t);
  const driver: VerifyDriverSpec = {
    id: 'd', kind: 'custom', timeoutMs: 10_000, envTemplate: { MARKER: marker, SVEGA_BEFORE_JSON: '{ "retry": 3 }' },
    exercise: `${touch}; printf '{"retry":%s}' "$(tr -cd 0-9 < "$SVEGA_REPO_ROOT/src/old/pay.ts")" > "$SVEGA_OBSERVED_JSON";
      grep -q 'retry = 5' "$SVEGA_REPO_ROOT/src/old/pay.ts" || exit 1`,
  };
  const run = { ...options, featureMap: [retry], drivers: [driver], expected: { f: '{"retry":5}' } };
  return { options: run, marker, driver };
}

export async function assertBlocked(
  report: FeatureDriverReport,
  marker: string,
  reason: string | RegExp,
  label = String(reason),
) {
  assert.equal(report.status, 'fail', label);
  assert.equal(report.features.length, 1, label);
  const [feature] = report.features;
  assert.ok(feature, label);
  assert.equal(feature.featureId, entry.id, label);
  assert.equal(feature.driverId, entry.driverId, label);
  assert.equal(feature.status, 'blocked', label);
  if (typeof reason === 'string') assert.deepEqual(feature.reasons, [reason], label);
  else assert.match(feature.reasons.join('\n'), reason, label);
  assert.deepEqual(feature.steps, {}, label);
  assert.deepEqual(feature.artifacts, [], label);
  assert.equal('workdir' in feature, false, label);
  assert.equal('reproduced' in feature, false, label);
  assert.ok(report.runDir, label);
  assert.deepEqual(await readdir(report.runDir), [], label);
  await assert.rejects(readFile(marker), { code: 'ENOENT' }, label);
}
