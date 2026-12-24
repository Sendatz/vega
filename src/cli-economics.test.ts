import { missionTestBinary } from './mission-exercise.test.fixture.js';
import { initCommittedGitRepo, runCliInProcess } from './cli-test-runner.test.fixture.js';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, delimiter, dirname, join, resolve } from 'node:path';
import test, { describe } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { resolveCacheRoot, resolveRepoStateDir } from './core/cache.js';
import { tryExecGitSyncInProcess } from './core/git.js';
import { acquireLock, releaseLock } from './core/lock.js';
import { economicsSamplesPath } from './core/economics-store.js';
import { averageCostText } from './cli-economics-display.js';
import { summarizeModelEconomics } from './core/routing-economics.js';

const cli = fileURLToPath(new URL('./cli.js', import.meta.url));

function git(cwd: string, ...args: string[]): string {
  return (tryExecGitSyncInProcess(cwd, args) ?? execFileSync('git', args, { cwd, encoding: 'utf8' })).trim();
}

let sharedExitOneShim: string | undefined;

function getSharedExitOneShim(): string {
  if (sharedExitOneShim !== undefined) return sharedExitOneShim;
  const dir = mkdtempSync(join(tmpdir(), 'svega-econ-shims-'));
  process.once('exit', () => { try { rmSync(dir, { recursive: true, force: true }) } catch {} });
  const shim = join(dir, 'exit-1.sh');
  writeFileSync(shim, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  return (sharedExitOneShim = shim);
}

function linkExitOneShim(targetPath: string): void {
  rmSync(targetPath, { force: true });
  if (process.platform !== 'win32') symlinkSync(getSharedExitOneShim(), targetPath);
  else writeFileSync(targetPath, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
}

function setupRepo(t: test.TestContext) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'svega-economics-repo-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, 'repo');
  const home = join(root, 'home');
  const bin = join(root, 'bin');
  const configDir = join(home, '.config', 'svega');
  for (const dir of [repo, bin, configDir]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(configDir, 'agents.json'), JSON.stringify({
    version: 1, strategy: { kind: 'fixed', target: 'strong' },
    targets: [{ id: 'cheap', harness: 'claude', costTier: 'low' }, { id: 'strong', harness: 'codex', costTier: 'high' }],
  }));
  initCommittedGitRepo(repo, { 'search.js': 'export const limit = 1;\n' }, 'init');
  linkExitOneShim(join(bin, 'gh'));
  const env: NodeJS.ProcessEnv = {
    ...process.env, HOME: home, XDG_CONFIG_HOME: join(home, '.config'),
    XDG_CACHE_HOME: join(home, '.cache'), SVEGA_CACHE_DIR: join(root, 'cache'),
    PATH: `${bin}${delimiter}${process.env.PATH ?? ''}`,
  };
  const run = async (...args: string[]) => runCliInProcess(['--cwd', repo, '--home', home, ...args], { cwd: repo, env, timeoutMs: 60_000 });
  const succeed = async (...args: string[]) => {
    const r = await run(...args);
    assert.equal(r.status, 0, `${args.join(' ')}\n${r.stdout}\n${r.stderr}`);
    return r.stdout;
  };
  const start = (...args: string[]) => new Promise<{ status: number | null; stderr: string }>((resolve, reject) => {
    const child = spawn(process.execPath, [cli, '--cwd', repo, '--home', home, ...args], {
      cwd: repo,
      env: { ...env, NODE_COMPILE_CACHE: join(resolveCacheRoot(), 'v8-compile-cache') },
    });
    let stderr = '';
    child.stdout.resume();
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', (status) => resolve({ status, stderr }));
  });
  const stored = () => !existsSync(join(root, 'cache', 'economics')) ? []
    : readdirSync(join(root, 'cache', 'economics')).flatMap((f) => readFileSync(join(root, 'cache', 'economics', f), 'utf8').trim().split('\n')).map((l) => JSON.parse(l));
  return { repo, bin, env, run, start, succeed, stored };
}

describe('cli economics', { concurrency: 2 }, () => {
test('concurrent job-run finish processes record the builder target once', async (t) => {
  const { repo, env, start, succeed, stored } = setupRepo(t);
  const run = JSON.parse(await succeed('job-run', 'prepare', '--prompt', 'Update notes', '--builder', 'cheap', '--verifier', 'strong', '--json'));
  const finish = async () => {
    for (;;) {
      const result = await start('job-run', 'finish', run.runId, run.jobs[0].jobId, '--verdict', 'changes-needed', '--summary', 'Not done');
      if (!/Lock job is held by PID/.test(result.stderr)) return result;
    }
  };
  const commonDir = realpathSync(git(repo, 'rev-parse', '--path-format=absolute', '--git-common-dir'));
  const repoId = basename(dirname(resolveRepoStateDir(commonDir, env)));
  const lock = await acquireLock(join(env.SVEGA_CACHE_DIR ?? '', 'locks'), `economics-${repoId}`);
  let pending;
  try {
    pending = Promise.all([finish(), finish()]);
    await delay(180);
    assert.deepEqual(stored(), []);
  } finally {
    await releaseLock(lock);
  }

  for (const { status, stderr } of await pending) {
    assert.equal(status, 0, stderr);
    assert.doesNotMatch(stderr, /Could not record model economics/);
  }
  assert.deepEqual(stored().map(({ runId, jobId, attempt }) => [runId, jobId, attempt]),
    [[run.runId, run.jobs[0].jobId, 1]]);
});

test('job-run finish appends the sample once when the economics lock outlasts the 30s wait', async (t) => {
  const { repo, env, start, succeed, stored } = setupRepo(t);
  const run = JSON.parse(await succeed('job-run', 'prepare', '--prompt', 'Update notes', '--builder', 'cheap', '--verifier', 'strong', '--json'));
  const commonDir = realpathSync(git(repo, 'rev-parse', '--path-format=absolute', '--git-common-dir'));
  const repoId = basename(dirname(resolveRepoStateDir(commonDir, env)));
  const lock = await acquireLock(join(env.SVEGA_CACHE_DIR ?? '', 'locks'), `economics-${repoId}`);
  t.after(() => releaseLock(lock));
  const speedUp = 300;
  const fastClock = `const now = Date.now, start = now(); Date.now = () => start + (now() - start) * ${speedUp};`;
  env.NODE_OPTIONS = `--import=data:text/javascript,${encodeURIComponent(fastClock)}`;
  const finish = async () => {
    const result = await start('job-run', 'finish', run.runId, run.jobs[0].jobId, '--verdict', 'changes-needed', '--summary', 'Not done');
    assert.equal(result.status, 0, result.stderr);
    assert.doesNotMatch(result.stderr, /Could not record model economics/);
  };

  const startedAt = performance.now();
  await finish();
  assert.ok(performance.now() - startedAt >= 30_000 / speedUp, 'gave up on the lock before 30s');
  await finish();

  assert.deepEqual(stored().map(({ runId, jobId, attempt }) => [runId, jobId, attempt]),
    [[run.runId, run.jobs[0].jobId, 1]]);
});

test('agents economics counts one run when concurrent job-run finish calls both append past a held lock', async (t) => {
  const { repo, env, start, succeed, stored } = setupRepo(t);
  const run = JSON.parse(await succeed('job-run', 'prepare', '--prompt', 'Update notes', '--builder', 'cheap', '--verifier', 'strong', '--test-mode', 'unit', '--json'));
  const { jobId } = run.jobs[0];
  await succeed('job-run', 'gate', run.runId, jobId, '--svega-bin', missionTestBinary(dirname(repo), 'search.js', 'export const limit = 1;\n'));
  const commonDir = realpathSync(git(repo, 'rev-parse', '--path-format=absolute', '--git-common-dir'));
  const repoId = basename(dirname(resolveRepoStateDir(commonDir, env)));
  const lock = await acquireLock(join(env.SVEGA_CACHE_DIR ?? '', 'locks'), `economics-${repoId}`);
  t.after(() => releaseLock(lock));
  const barrier = join(dirname(repo), 'barrier');
  mkdirSync(barrier);
  const economicsPath = resolve(economicsSamplesPath(env.SVEGA_CACHE_DIR ?? '', repoId));
  const originalNodeOptions = env.NODE_OPTIONS;
  const holdReadsUntilBothArrive = `
    import fs from 'node:fs/promises';
    import { readdirSync, writeFileSync } from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    import { setTimeout as delay } from 'node:timers/promises';
    const now = Date.now, start = now(); Date.now = () => start + (now() - start) * 300;
    const read = fs.readFile;
    let waited = false;
    fs.readFile = async (path, ...rest) => {
      if (String(path) !== ${JSON.stringify(economicsPath)} || waited) return read(path, ...rest);
      waited = true;
      let result;
      let readError;
      try {
        result = await read(path, ...rest);
      } catch (error) {
        readError = error;
      }
      Date.now = now;
      const contents = readError?.code === 'ENOENT' ? 'missing' : readError ? 'error' : result.length === 0 ? 'empty' : 'non-empty';
      writeFileSync(${JSON.stringify(join(barrier, 'read-'))} + process.pid, contents);
      while (readdirSync(${JSON.stringify(barrier)}).filter((name) => name.startsWith('read-')).length < 2) await delay(10);
      if (readError) throw readError;
      return result;
    };
    syncBuiltinESMExports();
  `;
  env.NODE_OPTIONS = `--import=data:text/javascript,${encodeURIComponent(holdReadsUntilBothArrive)}`;
  const finish = async () => {
    for (;;) {
      const result = await start('job-run', 'finish', run.runId, jobId, '--verdict', 'approve', '--summary', 'Done');
      if (!/Lock job is held by PID/.test(result.stderr)) return result;
    }
  };

  for (const { status, stderr } of await Promise.all([finish(), finish()])) {
    assert.equal(status, 0, stderr);
    assert.doesNotMatch(stderr, /Could not record model economics/);
  }

  if (originalNodeOptions === undefined) delete env.NODE_OPTIONS;
  else env.NODE_OPTIONS = originalNodeOptions;
  const readMarkers = readdirSync(barrier).filter((name) => name.startsWith('read-'));
  assert.equal(new Set(readMarkers.map((name) => name.slice(5))).size, 2);
  assert.equal(readMarkers.length, 2);
  for (const marker of readMarkers) assert.match(readFileSync(join(barrier, marker), 'utf8'), /^(missing|empty)$/);

  const sample = [run.runId, jobId, 1, true];
  assert.deepEqual(stored().map(({ runId, jobId, attempt, passed }) => [runId, jobId, attempt, passed]), [sample, sample]);
  const [summary] = JSON.parse(await succeed('agents', 'economics', '--json')).economics;
  assert.equal(summary.totalRuns, 1);
  assert.equal(summary.passedRuns, 1);
});
});

test('averageCostText keeps unknown, measured zero and partial averages distinct', () => {
  const run = (runId: string, targetId: string, costUsd?: number) => ({
    runId, targetId, passed: true, timestamp: '2026-01-01T00:00:00Z', ...(costUsd === undefined ? {} : { costUsd }),
  });
  const rows = summarizeModelEconomics([run('1', 'a'), run('2', 'b', 0), run('3', 'c', 2), run('4', 'c')]);

  assert.deepEqual(rows.map(averageCostText), ['unknown', '0.0000', '2.0000 (partial: 1/2 priced)']);
});
