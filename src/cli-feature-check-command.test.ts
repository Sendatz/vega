import assert from 'node:assert/strict';
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import test from 'node:test';
import { runCliInProcess } from './cli-test-runner.test.fixture.js';
import { driverScript, fixture as candidateFixture, git as fixtureGit } from './runners/verified-candidate.test.fixture.js';

async function invoke(args: readonly string[], env: NodeJS.ProcessEnv = {}) {
  return runCliInProcess(args, { env: { ...process.env, ...env } });
}

function snapshot(directory: string): readonly string[] {
  const entries: string[] = [];
  function visit(path: string): void {
    for (const name of readdirSync(path).sort()) {
      const entry = join(path, name);
      const info = statSync(entry);
      const key = `${relative(directory, entry)}:${info.mtimeMs}`;
      if (info.isDirectory()) {
        entries.push(`${key}/`);
        visit(entry);
      } else {
        entries.push(`${key}:${readFileSync(entry).toString('base64')}`);
      }
    }
  }
  visit(directory);
  return entries;
}

test('check-features reports a verified candidate in both modes with leading global options', async () => {
  const value = await candidateFixture();
  const home = join(value.parent, 'home');
  const cache = join(value.parent, 'private-cache');
  mkdirSync(home);
  mkdirSync(cache);
  writeFileSync(join(value.parent, 'driver.mjs'), driverScript);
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
  const refs = ['--head', headSha, '--trunk', baseSha, '--json'];
  const approved = await invoke(['trust', 'approve', ...globals], env);
  assert.equal(approved.code, 0, approved.stderr);
  const recorded = await invoke(['pr', 'record-review', '--pr', '599', '--owner', 'Builder', '--verifier', 'Reviewer',
    '--decision', 'pass', '--summary', 'Synthetic review', '--evidence', 'Synthetic evidence', '--base', baseSha,
    '--head', headSha, ...globals], env);
  assert.equal(recorded.code, 0, recorded.stderr);
  const verified = await invoke([...globals, 'pr', 'verify-features', '--pr', '599', '--by', 'Reviewer', ...refs], env);
  assert.equal(verified.code, 0, verified.stdout + verified.stderr);
  const before = snapshot(cache);
  const beforeHome = snapshot(home);
  for (const mode of ['shadow', 'enforce'] as const) {
    const result = await invoke([...globals, 'pr', 'check-features', '--pr', '599', '--mode', mode, ...refs], env);
    const report: unknown = JSON.parse(result.stdout);
    assert.ok(report && typeof report === 'object' && 'valid' in report && report.valid === true, result.stdout);
    assert.ok('eligible' in report && typeof report.eligible === 'boolean');
    assert.equal(result.code, mode === 'shadow' || report.eligible ? 0 : 1, result.stdout);
  }
  assert.equal(snapshot(cache).join('\n'), before.join('\n'));
  assert.equal(snapshot(home).join('\n'), beforeHome.join('\n'));
});
