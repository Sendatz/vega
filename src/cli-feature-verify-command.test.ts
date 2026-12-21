import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { runCliInProcess } from './cli-test-runner.test.fixture.js';
import { driverScript, fixture as candidateFixture, git as fixtureGit } from './runners/verified-candidate.test.fixture.js';

async function invoke(args: readonly string[], env: NodeJS.ProcessEnv = {}) {
  return runCliInProcess(args, { env: { ...process.env, ...env } });
}

test('issues a receipt for a reviewed feature with leading global options', async () => {
  const value = await candidateFixture();
  const home = join(value.parent, 'home');
  const cache = join(value.parent, 'private-cache');
  mkdirSync(home);
  mkdirSync(cache);
  const script = join(value.parent, 'driver.mjs');
  writeFileSync(script, driverScript);
  const overlay = {
    verify: {
      drivers: [{ ...value.driver, origin: undefined }],
      featureMap: [{ ...value.feature, origin: undefined }],
    },
  };
  const baseSha = await value.commit('main', { '.svega.json': JSON.stringify(overlay) });
  fixtureGit(value.root, 'branch', '-f', 'reviewed-topic', 'main');
  const headSha = await value.commit('reviewed-topic', { 'src/app.txt': 'fixed\n' });
  const env = {
    PATH: process.env.PATH,
    SVEGA_CACHE_DIR: cache,
    SVEGA_VERIFIER_SIGNING_KEY: 'private-test-review-key',
    SVEGA_AUTHORIZED_VERIFIERS: 'Reviewer',
    SVEGA_PR_NUMBER: '599',
    SVEGA_PR_HEAD_SHA: headSha,
    SVEGA_UNATTENDED_FEATURES: 'app',
    SVEGA_AUDIT_PERCENT: '0',
  };
  const globals = ['--cwd', value.root, '--home', home];
  const approved = await invoke(['trust', 'approve', ...globals], env);
  assert.equal(approved.code, 0, approved.stderr);
  const recorded = await invoke(['pr', 'record-review', '--pr', '599', '--owner', 'Builder', '--verifier', 'Reviewer',
    '--decision', 'pass', '--summary', 'Synthetic review', '--evidence', 'Synthetic evidence', '--base', baseSha,
    '--head', headSha, ...globals], env);
  assert.equal(recorded.code, 0, recorded.stderr);
  const result = await invoke([...globals, 'pr', 'verify-features', '--pr', '599', '--by', 'Reviewer',
    '--head', headSha, '--trunk', baseSha, '--json'], env);
  assert.equal(result.code, 0, result.stdout + result.stderr);
  const report: unknown = JSON.parse(result.stdout);
  assert.ok(report && typeof report === 'object' && 'valid' in report && report.valid === true);
  assert.ok('receiptPath' in report && typeof report.receiptPath === 'string');
});
