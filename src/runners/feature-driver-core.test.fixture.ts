import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import type { TestContext } from 'node:test';
import { copyTemplateDirSync, ensureDir, resolveCacheRoot } from '../core/cache.js';
import { tryExecGitSyncInProcess } from '../core/git.js';
import type { VerifyDriverSpec } from '../types.js';
import type { FeatureDriverOptions, FeatureDriverReport } from './feature-driver.js';

export function setupFeatureDriverCoreEnv(): void {
  for (const name of Object.keys(process.env)) if (name.startsWith('GIT_')) delete process.env[name];
  process.env.GIT_CONFIG_GLOBAL = process.platform === 'win32' ? 'NUL' : '/dev/null';
  process.env.GIT_CONFIG_NOSYSTEM = '1';
  process.env.GIT_ATTR_NOSYSTEM = '1';
  const nodeBin = dirname(process.execPath);
  if (!(process.env.PATH ?? '').startsWith(`${nodeBin}${delimiter}`)) {
    process.env.PATH = [nodeBin, process.env.PATH].join(delimiter);
  }
}

const driverSource = `import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
const { CALLS, SVEGA_FEATURE_ID: id, SVEGA_OBSERVED_JSON: observed } = process.env;
const fail = (code, reason) => { process.stderr.write(reason + '\\n'); process.exitCode = code; };
const record = (line) => appendFileSync(CALLS, line + '\\n');
const modes = {
  exercise() {
    record(id);
    const value = readFileSync('value', 'utf8');
    writeFileSync(observed, value);
    if (value !== 'true') fail(1, 'disabled');
  },
  malformed() { record(id); writeFileSync(observed, '{\\n'); },
  teardown: () => record('done ' + id),
  offline: () => fail(2, 'offline'),
  busy: () => fail(3, 'busy'),
};
modes[process.argv[2]]();
`;

let driverScript = '';

export function driverCommand(mode: 'exercise' | 'malformed' | 'teardown' | 'offline' | 'busy'): string {
  return `"${process.execPath}" "${driverScript}" ${mode}`;
}

export const entry = { id: 'setting', driverId: 'reader', required: true, scenario: 'read setting', coveredFiles: ['value'] };
export const changedPaths = ['guide.md', 'value'];

let cachedCoreTpl: { readonly repoDir: string; readonly baseSha: string; readonly headSha: string } | undefined;

function ensureCoreTpl() {
  if (cachedCoreTpl === undefined) {
    const tplRoot = realpathSync(mkdtempSync(join(tmpdir(), 'svega-fdcore-tpl-')));
    process.once('exit', () => {
      try {
        rmSync(tplRoot, { recursive: true, force: true });
      } catch {}
    });
    const repoDir = join(tplRoot, 'caller');
    driverScript = join(tplRoot, 'driver.mjs');
    writeFileSync(driverScript, driverSource);
    const gitEnv: NodeJS.ProcessEnv = {
      PATH: process.env.PATH,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
      GIT_ATTR_NOSYSTEM: '1',
    };
    const git = (...a: string[]) => (tryExecGitSyncInProcess(repoDir, a, gitEnv) ?? execFileSync('git', a, { cwd: repoDir, env: gitEnv, encoding: 'utf8' })).trim();
    if (tryExecGitSyncInProcess(tplRoot, ['init', '--template=', '-qb', 'main', repoDir], gitEnv) === undefined) {
      execFileSync('git', ['init', '--template=', '-qb', 'main', repoDir], { env: gitEnv });
    }
    const commit = (val: string): string => {
      writeFileSync(join(repoDir, 'value'), val);
      git('add', '--all');
      git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', val);
      return git('rev-parse', 'HEAD');
    };
    const baseSha = commit('false');
    writeFileSync(join(repoDir, 'guide.md'), 'unmapped');
    const headSha = commit('true');
    cachedCoreTpl = { repoDir, baseSha, headSha };
  }
  return cachedCoreTpl;
}

export async function fixture(t: TestContext) {
  const cacheRoot = resolveCacheRoot();
  await ensureDir(cacheRoot);
  const root = await mkdtemp(join(await realpath(cacheRoot), 'feature driver-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const repoRoot = join(root, 'caller');
  const calls = join(root, 'calls');
  const { repoDir, baseSha, headSha } = ensureCoreTpl();
  copyTemplateDirSync(repoDir, repoRoot);
  const driver: VerifyDriverSpec = {
    id: 'reader', kind: 'cli', envTemplate: { CALLS: calls, SVEGA_BEFORE_JSON: 'false' },
    exercise: driverCommand('exercise'),
    teardown: driverCommand('teardown'),
  };
  const options: FeatureDriverOptions = {
    repoRoot, cacheRoot: join(root, 'run cache'), baseSha: 'main^', headSha: 'main',
    featureMap: [entry], drivers: [driver], expected: { setting: 'true' },
    authorization: { trust: 'trusted', approvedDriverIds: ['reader'] },
  };
  const summary = { baseSha, headSha, changedPaths, uncoveredPaths: ['guide.md'], requiredFeatureIds: ['setting'] };
  return { options, summary, driver, calls };
}

export async function assertBlocked(
  input: Awaited<ReturnType<typeof fixture>>, report: FeatureDriverReport, reason: string,
) {
  const { runDir, ...result } = report;
  assert.ok(runDir);
  assert.equal(dirname(runDir), input.options.cacheRoot);
  assert.deepEqual(result, {
    ...input.summary, status: 'fail', features: [{
      featureId: 'setting', driverId: 'reader', required: true, scenario: 'read setting',
      status: 'blocked', reasons: [reason], steps: {}, artifacts: [],
    }],
  });
  await assert.rejects(readFile(input.calls), { code: 'ENOENT' });
}
