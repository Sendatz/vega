import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, delimiter, dirname } from 'node:path';
import { test } from 'node:test';
import { initCommittedGitRepo, runCliInProcess } from './cli-test-runner.test.fixture.js';
import { cachedRealGitPath } from './host-tools.test.fixture.js';
import { tryCommitAllLooseSync, tryResolveLooseHeadSync } from './core/git.js';
import { withAmbientEnv } from './core/signing-env.js';

const isolatedGitEnv: NodeJS.ProcessEnv = {
  PATH: process.platform === 'win32'
    ? [dirname(process.execPath), dirname(cachedRealGitPath())].join(delimiter)
    : '/usr/bin:/bin',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_ATTR_NOSYSTEM: '1',
};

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
    env: { ...isolatedGitEnv, HOME: home, XDG_CONFIG_HOME: join(home, '.config'), XDG_CACHE_HOME: join(home, '.cache') },
  });
}

function coverage(report: DoctorView): DoctorCheckView | undefined {
  return report.checks.find((check) => check.id === 'feature-coverage');
}

function snapshotRepoState(repo: string): readonly string[] {
  const out: string[] = [
    `HEAD:${readFileSync(join(repo, '.git', 'HEAD'), 'utf8')}`,
    `INDEX:${existsSync(join(repo, '.git', 'index')) ? readFileSync(join(repo, '.git', 'index')).toString('base64') : ''}`,
  ];
  for (const rel of readdirSync(repo, { recursive: true }).map(String).sort()) {
    if (rel === '.git' || rel.startsWith('.git/') || rel.startsWith('.git\\')) continue;
    const full = join(repo, rel);
    const st = statSync(full);
    out.push(st.isFile() ? `${rel}:${readFileSync(full, 'utf8')}` : `${rel}/`);
  }
  return out;
}

test('doctor checks changed-path feature coverage without executing plans or mutating targets', async (t) => {
  const { root, cwd, home } = fixture();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const before = await doctor(cwd, home, '--json');
  assert.equal(before.code, 0, before.stderr);
  assert.equal(coverage(JSON.parse(before.stdout) as DoctorView), undefined);

  const base = tryResolveLooseHeadSync(cwd);
  assert.ok(base !== undefined);
  writeFileSync(join(cwd, 'src.ts'), 'export const value = 2;\n');
  assert.notEqual(withAmbientEnv(isolatedGitEnv, () => tryCommitAllLooseSync(cwd, { message: 'Change source' })), undefined);
  const previousCommit = await doctor(cwd, home, '--base', base, '--json');
  assert.equal(previousCommit.code, 0, previousCommit.stderr);
  assert.equal(coverage(JSON.parse(previousCommit.stdout) as DoctorView)?.status, 'warn');

  writeFileSync(join(cwd, 'new-file.ts'), 'export const added = true;\n');
  const dirtyStatus = snapshotRepoState(cwd);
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
  assert.deepEqual(snapshotRepoState(cwd), dirtyStatus);
  assert.deepEqual(readdirSync(home), []);
});
