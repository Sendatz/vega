import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { driverScript, fixture as candidateFixture, git as fixtureGit, spawns } from './runners/verified-candidate.test.fixture.js';

const cliPath = fileURLToPath(new URL('../bin/svega', import.meta.url));

function repository() {
  const root = mkdtempSync(join(tmpdir(), 'svega-feature-check-'));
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

test('check-features rejects malformed arguments before repository discovery', () => {
  const root = mkdtempSync(join(tmpdir(), 'svega-feature-check-invalid-'));
  try {
    const result = invoke(['pr', 'check-features', '--pr', '2', '--mode', 'audit', '--cwd', join(root, 'missing')]);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /--mode must be shadow or enforce/u);
    assert.doesNotMatch(result.stderr, /not a git repository/u);
    const json = invoke(['pr', 'check-features', '--pr', '2', '--mode', 'shadow', '--mode', 'enforce', '--json', '--cwd', join(root, 'missing')]);
    assert.equal(json.code, 1);
    assert.match(json.stdout, /Duplicate --mode option/u);
    assert.doesNotMatch(json.stdout, /not a git repository/u);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('check-features stays strict when global options precede the action', () => {
  const root = mkdtempSync(join(tmpdir(), 'svega-feature-check-leading-'));
  const missing = join(root, 'missing');
  const action = ['check-features', '--pr', '2', '--mode', 'shadow'];
  const invalid = [['--dry-run'], ['--zzz=private-value'], ['--help'], ['-h'], ['--by', 'Reviewer']];
  try {
    for (const name of ['--cwd', '--home']) {
      for (const prefix of [[name, missing, 'pr'], ['pr', name, missing]]) {
        for (const extra of invalid) {
          const result = invoke([...prefix, ...action, ...extra, '--json']);
          const label = [...prefix, ...extra].join(' ');
          assert.equal(result.code, 1, label);
          const report: unknown = JSON.parse(result.stdout);
          assert.ok(report && typeof report === 'object' && 'eligible' in report && report.eligible === false, label);
          assert.ok('mode' in report && report.mode === null, label);
          assert.doesNotMatch(result.stdout, /Reviewer|private-value/u);
        }
      }
    }
    const text = invoke(['--cwd', missing, 'pr', ...action, '--dry-run']);
    assert.equal(text.code, 1);
    assert.match(text.stderr, /Unsupported feature option --dry-run/u);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('check-features fails closed for an absent review in both modes', () => {
  const value = repository();
  const cache = join(value.root, 'private-cache');
  mkdirSync(cache);
  try {
    for (const mode of ['shadow', 'enforce'] as const) {
      const result = invoke(['pr', 'check-features', '--pr', '2', '--mode', mode, '--json', '--cwd', value.cwd, '--home', value.home], {
        SVEGA_CACHE_DIR: cache,
        SVEGA_VERIFIER_SIGNING_KEY: 'private-test-key',
      });
      assert.equal(result.code, 1);
      const report: unknown = JSON.parse(result.stdout);
      assert.ok(report && typeof report === 'object' && 'valid' in report && report.valid === false);
      assert.ok('eligible' in report && report.eligible === false);
      assert.ok('pr' in report && report.pr === 2);
      assert.ok('mode' in report && report.mode === mode);
      assert.ok('reasons' in report && Array.isArray(report.reasons) && report.reasons.length > 0);
      assert.ok('risk' in report && report.risk === null);
      assert.doesNotMatch(result.stdout, /private-test-key/u);
    }
  } finally {
    rmSync(value.root, { recursive: true, force: true });
  }
});

test('shadow and enforce compare the same reviewed candidate without issuing evidence', async () => {
  const value = await candidateFixture();
  const home = join(value.parent, 'check-home');
  const cache = join(value.parent, 'check-cache');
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
  const before = snapshot(cache);
  const beforeHome = snapshot(home);
  const reports: unknown[] = [];
  for (const mode of ['shadow', 'enforce'] as const) {
    const result = invoke(['pr', 'check-features', '--pr', '599', '--mode', mode, '--head', headSha,
      '--trunk', baseSha, '--json', '--cwd', value.root, '--home', home], env);
    assert.equal(result.code, mode === 'shadow' ? 0 : 1, result.stderr);
    const report: unknown = JSON.parse(result.stdout);
    assert.ok(report && typeof report === 'object' && 'valid' in report && report.valid === false);
    assert.ok('eligible' in report && report.eligible === false);
    assert.ok('risk' in report && typeof report.risk === 'object' && report.risk !== null && 'tier' in report.risk);
    assert.ok('reasons' in report && Array.isArray(report.reasons)
      && report.reasons.some((reason: unknown) => typeof reason === 'string' && reason.includes('No feature map')));
    assert.doesNotMatch(result.stdout, /private-test-review-key/u);
    reports.push(report);
  }
  assert.equal(snapshot(cache).join('\n'), before.join('\n'));
  assert.equal(snapshot(home).join('\n'), beforeHome.join('\n'));
  const report = reports[0];
  assert.ok(report && typeof report === 'object' && 'head' in report && report.head === headSha);
  assert.ok('trunk' in report && report.trunk === baseSha);
  assert.ok('candidateTree' in report && typeof report.candidateTree === 'string' && report.candidateTree.length > 0);
  assert.deepEqual(await spawns(value.spawnLog), []);
});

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
  const approved = invoke(['trust', 'approve', ...globals], env);
  assert.equal(approved.code, 0, approved.stderr);
  const recorded = invoke(['pr', 'record-review', '--pr', '599', '--owner', 'Builder', '--verifier', 'Reviewer',
    '--decision', 'pass', '--summary', 'Synthetic review', '--evidence', 'Synthetic evidence', '--base', baseSha,
    '--head', headSha, ...globals], env);
  assert.equal(recorded.code, 0, recorded.stderr);
  const verified = invoke([...globals, 'pr', 'verify-features', '--pr', '599', '--by', 'Reviewer', ...refs], env);
  assert.equal(verified.code, 0, verified.stdout + verified.stderr);
  const before = snapshot(cache);
  const beforeHome = snapshot(home);
  for (const mode of ['shadow', 'enforce'] as const) {
    const result = invoke([...globals, 'pr', 'check-features', '--pr', '599', '--mode', mode, ...refs], env);
    const report: unknown = JSON.parse(result.stdout);
    assert.ok(report && typeof report === 'object' && 'valid' in report && report.valid === true, result.stdout);
    assert.ok('eligible' in report && typeof report.eligible === 'boolean');
    assert.equal(result.code, mode === 'shadow' || report.eligible ? 0 : 1, result.stdout);
  }
  assert.equal(snapshot(cache).join('\n'), before.join('\n'));
  assert.equal(snapshot(home).join('\n'), beforeHome.join('\n'));
});

test('pr help lists check-features usage', () => {
  const result = invoke(['pr', '--help']);
  assert.equal(result.code, 0);
  assert.match(result.stdout, /svega pr check-features --pr <n> --mode <shadow\|enforce>/u);
});
