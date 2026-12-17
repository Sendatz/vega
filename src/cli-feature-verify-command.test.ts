import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { fixture as candidateFixture, git as fixtureGit } from './runners/verified-candidate.test.fixture.js';

const cliPath = fileURLToPath(new URL('../bin/svega', import.meta.url));

function repository() {
  const root = mkdtempSync(join(tmpdir(), 'svega-feature-cli-'));
  const cwd = join(root, 'repo');
  const home = join(root, 'home');
  mkdirSync(cwd);
  mkdirSync(home);
  const git = (...args: string[]) => execFileSync('git', args, { cwd, stdio: 'pipe' });
  git('init', '-q');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.test', '-c', 'commit.gpgsign=false', 'commit', '--allow-empty', '-qm', 'Initial');
  return { root, cwd, home };
}

function invoke(args: readonly string[], env: NodeJS.ProcessEnv = {}) {
  const result = spawnSync(process.execPath, [cliPath, ...args], {
    encoding: 'utf8', env: { ...process.env, ...env },
  });
  return { code: result.status ?? 1, stdout: result.stdout, stderr: result.stderr };
}

test('verify-features rejects unsupported arguments before accessing repository state', () => {
  const root = mkdtempSync(join(tmpdir(), 'svega-feature-invalid-'));
  let stderr = '';
  try {
    const result = invoke(['pr', 'verify-features', '--pr', '2', '--by', 'Reviewer', '--dry-run', '--cwd', join(root, 'missing')]);
    assert.equal(result.code, 1);
    stderr = result.stderr;
    assert.match(stderr, /Unsupported feature option --dry-run/u);
    const json = invoke(['pr', 'verify-features', '--pr', '2', '--by', 'Reviewer', '--dry-run', '--json', '--cwd', join(root, 'missing')]);
    assert.equal(json.code, 1);
    const report: unknown = JSON.parse(json.stdout);
    assert.ok(report && typeof report === 'object' && 'valid' in report && report.valid === false);
    assert.doesNotMatch(json.stdout, /Reviewer/u);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('verifies a signed review through the CLI and reports an absent feature map', async () => {
  const value = await candidateFixture();
  const home = join(value.parent, 'home');
  const cache = join(value.parent, 'private-cache');
  mkdirSync(home);
  mkdirSync(cache);
  const headSha = value.options.headSha;
  const baseSha = value.options.baseSha;
  fixtureGit(value.root, 'checkout', '-q', 'reviewed-topic');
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
  const recorded = invoke(['pr', 'record-review', '--pr', '599', '--owner', 'Builder', '--verifier', 'Reviewer',
    '--decision', 'pass', '--summary', 'Synthetic review', '--evidence', 'Synthetic evidence', '--base', baseSha,
    '--head', headSha, '--cwd', value.root, '--home', home], env);
  assert.equal(recorded.code, 0, recorded.stderr);
  const result = invoke(['pr', 'verify-features', '--pr', '599', '--by', 'Reviewer', '--head', headSha,
    '--trunk', baseSha, '--json', '--cwd', value.root, '--home', home], env);
  assert.equal(result.code, 1);
  const report: unknown = JSON.parse(result.stdout);
  assert.ok(report && typeof report === 'object' && 'valid' in report && report.valid === false);
  assert.ok('reasons' in report && Array.isArray(report.reasons));
  assert.ok(report.reasons.some((reason: unknown) => typeof reason === 'string' && reason.includes('No feature map')), result.stdout);
  assert.doesNotMatch(result.stdout, /private-test-review-key/u);
  const text = invoke(['pr', 'verify-features', '--pr', '599', '--by', 'Reviewer', '--head', headSha,
    '--trunk', baseSha, '--cwd', value.root, '--home', home], env);
  assert.match(text.stdout, /PR #599 candidate tree [a-f0-9]{40,64}: invalid/u);
});

test('verify-features reports missing review evidence as invalid JSON without echoing inputs', () => {
  const value = repository();
  try {
    const result = invoke(['pr', 'verify-features', '--pr', '2', '--by', 'Reviewer', '--json', '--cwd', value.cwd, '--home', value.home],
      { SVEGA_VERIFIER_SIGNING_KEY: 'private-test-key' });
    assert.equal(result.code, 1);
    const report: unknown = JSON.parse(result.stdout);
    assert.ok(report && typeof report === 'object' && 'valid' in report && report.valid === false);
    assert.doesNotMatch(result.stdout, /private-test-key/u);
  } finally {
    rmSync(value.root, { recursive: true, force: true });
  }
});
