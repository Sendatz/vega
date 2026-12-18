import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { initCommittedGitRepo, runCliInProcess } from './cli-test-runner.test.fixture.js';
import { execGit, tryCommitAllLooseSync } from './core/git.js';

interface DoctorCheckView {
  readonly id: string;
  readonly status: string;
  readonly message: string;
}

interface DoctorView {
  readonly status: string;
  readonly checks: readonly DoctorCheckView[];
}

function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'svega-doctor-coverage-')));
  const cwd = join(root, 'repo');
  const home = join(root, 'home');
  mkdirSync(home);
  initCommittedGitRepo(cwd, { 'src.ts': 'export const value = 1;\n' }, 'Initial source');
  return { root, cwd, home };
}

async function doctor(cwd: string, home: string, ...args: string[]) {
  return runCliInProcess(['doctor', '--cwd', cwd, '--home', home, ...args], {
    env: { ...process.env, HOME: home, XDG_CONFIG_HOME: join(home, '.config'), XDG_CACHE_HOME: join(home, '.cache') },
  });
}

function coverage(report: DoctorView): DoctorCheckView | undefined {
  return report.checks.find((check) => check.id === 'feature-coverage');
}

test('doctor checks changed-path feature coverage without executing plans or mutating targets', async (t) => {
  const { root, cwd, home } = fixture();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const before = await doctor(cwd, home, '--json');
  assert.equal(before.code, 0, before.stderr);
  assert.equal(coverage(JSON.parse(before.stdout) as DoctorView), undefined);

  const base = (await execGit(cwd, ['rev-parse', 'HEAD'])).trim();
  writeFileSync(join(cwd, 'src.ts'), 'export const value = 2;\n');
  assert.notEqual(tryCommitAllLooseSync(cwd, { message: 'Change source' }), undefined);
  const previousCommit = await doctor(cwd, home, '--base', base, '--json');
  assert.equal(previousCommit.code, 0, previousCommit.stderr);
  assert.equal(coverage(JSON.parse(previousCommit.stdout) as DoctorView)?.status, 'warn');

  writeFileSync(join(cwd, 'new-file.ts'), 'export const added = true;\n');
  const dirtyStatus = await execGit(cwd, ['status', '--porcelain']);
  const dirty = await doctor(cwd, home, '--json');
  assert.equal(dirty.code, 0, dirty.stderr);
  const dirtyCheck = coverage(JSON.parse(dirty.stdout) as DoctorView);
  assert.equal(dirtyCheck?.status, 'warn');
  assert.match(dirtyCheck?.message ?? '', /new-file\.ts/);
  assert.match(dirty.stdout, /"id": "feature-coverage"/);
  const text = await doctor(cwd, home);
  assert.equal(text.code, 0, text.stderr);
  assert.match(text.stdout, /WARN feature-coverage/);
  assert.match(text.stdout, /new-file\.ts/);
  assert.equal(await execGit(cwd, ['status', '--porcelain']), dirtyStatus);
  assert.deepEqual(readdirSync(home), []);
});

test('doctor sanitizes invalid base and policy resolution errors', async (t) => {
  const { root, cwd, home } = fixture();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(cwd, 'changed.ts'), 'export const changed = true;\n');
  const invalidBase = await doctor(cwd, home, '--base', 'missing-ref', '--json');
  assert.equal(invalidBase.code, 0, invalidBase.stderr);
  const invalidReport = JSON.parse(invalidBase.stdout) as DoctorView;
  assert.equal(coverage(invalidReport)?.status, 'warn');
  assert.doesNotMatch(coverage(invalidReport)?.message ?? '', /missing-ref|ENOENT|fatal:/iu);
  assert.match(coverage(invalidReport)?.message ?? '', /svega doctor/u);

  writeFileSync(join(cwd, '.svega.json'), '{"packs":["../../outside"]}');
  const badPolicy = await doctor(cwd, home, '--json');
  assert.equal(badPolicy.code, 0, badPolicy.stderr);
  const badPolicyCheck = coverage(JSON.parse(badPolicy.stdout) as DoctorView);
  assert.equal(badPolicyCheck?.status, 'warn');
  assert.doesNotMatch(badPolicyCheck?.message ?? '', /outside|\.svega\.json|ENOENT/iu);
  assert.match(badPolicyCheck?.message ?? '', /svega doctor/u);
  assert.deepEqual(readdirSync(home), []);
});

test('doctor sanitizes a registered policy pack pin mismatch', async (t) => {
  const { root, cwd, home } = fixture();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const packDir = join(root, 'private-pack');
  mkdirSync(packDir);
  writeFileSync(join(packDir, 'svega-pack.json'), JSON.stringify({
    version: 1, id: 'private-pack', name: 'Private Pack', scope: 'project',
  }));
  writeFileSync(join(cwd, 'changed.ts'), 'export const changed = true;\n');
  const configDir = join(home, '.config', 'svega');
  mkdirSync(configDir, { recursive: true });
  mkdirSync(join(home, '.cache', 'svega', 'packs'), { recursive: true });
  writeFileSync(join(configDir, 'packs.json'), JSON.stringify({ version: 1, packs: [{
    id: 'private-pack', source: packDir, scope: 'project', sha256: '0'.repeat(64), addedAt: '',
  }] }));
  const result = await doctor(cwd, home, '--json');
  assert.equal(result.code, 1, result.stderr);
  const check = coverage(JSON.parse(result.stdout) as DoctorView);
  assert.equal(check?.status, 'warn');
  assert.match(check?.message ?? '', /svega doctor/u);
  assert.doesNotMatch(check?.message ?? '', /private-pack|pin|SHA|\.cache/iu);
  assert.deepEqual(readdirSync(home).sort(), ['.cache', '.config']);
  assert.deepEqual(readdirSync(configDir).sort(), ['packs.json']);
  assert.deepEqual(readdirSync(join(home, '.cache', 'svega', 'packs')), []);
});

test('doctor never runs an untrusted overlay driver and reports the missing plan', async (t) => {
  const { root, cwd, home } = fixture();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const sentinel = join(root, 'sentinel');
  writeFileSync(join(cwd, '.svega.json'), JSON.stringify({ verify: {
    drivers: [{ id: 'smoke', kind: 'cli', exercise: `touch ${sentinel}` }],
    featureMap: [{ id: 'app', coveredFiles: ['src.ts'], driverId: 'smoke', scenario: 'app works' }],
  } }));
  writeFileSync(join(cwd, 'src.ts'), 'export const value = 2;\n');
  const result = await doctor(cwd, home, '--json');
  assert.equal(result.code, 0, result.stderr);
  const check = coverage(JSON.parse(result.stdout) as DoctorView);
  assert.equal(check?.status, 'warn');
  assert.match(check?.message ?? '', /valid trusted verification plan/u);
  assert.equal(readdirSync(root).includes('sentinel'), false);
  assert.doesNotMatch(readFileSync(join(cwd, '.svega.json'), 'utf8'), /trust approve/iu);
});
