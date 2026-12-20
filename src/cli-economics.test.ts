import { missionTestBinary } from './mission-exercise.test.fixture.js';

import { initCommittedGitRepo, runCliInProcess } from './cli-test-runner.test.fixture.js';

import assert from 'node:assert/strict';

import { execFileSync, spawn } from 'node:child_process';

import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';

import { tmpdir } from 'node:os';

import { basename, delimiter, dirname, join, resolve } from 'node:path';

import test from 'node:test';

import { setTimeout as delay } from 'node:timers/promises';

import { fileURLToPath } from 'node:url';

import { resolveCacheRoot, resolveRepoStateDir } from './core/cache.js';

import { acquireLock, releaseLock } from './core/lock.js';

import { economicsSamplesPath } from './core/economics-store.js';

const cli = fileURLToPath(new URL('./cli.js', import.meta.url));

function giveTargetsModels(repo: string, escalation?: { afterFailures: number; target: string }) {
  writeFileSync(join(dirname(repo), 'home', '.config', 'svega', 'agents.json'), JSON.stringify({
    version: 1,
    targets: [
      { id: 'cheap', harness: 'claude', costTier: 'low', model: 'vendor-small' },
      { id: 'strong', harness: 'claude', costTier: 'high', model: 'vendor-large' },
    ],
    strategy: { kind: 'fixed', target: 'strong' },
    ...(escalation === undefined ? {} : { escalation }),
  }));
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

let sharedExitOneShim: string | undefined;

function getSharedExitOneShim(): string {
  if (sharedExitOneShim !== undefined) return sharedExitOneShim;
  const dir = mkdtempSync(join(tmpdir(), 'svega-econ-shims-'));
  process.once('exit', () => {
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
  });
  const shim = join(dir, 'exit-1.sh');
  writeFileSync(shim, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  sharedExitOneShim = shim;
  return shim;
}

function linkExitOneShim(targetPath: string): void {
  rmSync(targetPath, { force: true });
  if (process.platform !== 'win32') {
    symlinkSync(getSharedExitOneShim(), targetPath);
  } else {
    writeFileSync(targetPath, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  }
}

function setupRepo(t: test.TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'svega-economics-repo-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, 'repo');
  const home = join(root, 'home');
  const bin = join(root, 'bin');
  const configDir = join(home, '.config', 'svega');
  for (const dir of [repo, bin, configDir]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(configDir, 'agents.json'), JSON.stringify({
    version: 1,
    targets: [
      { id: 'cheap', harness: 'claude', costTier: 'low' },
      { id: 'strong', harness: 'codex', costTier: 'high' },
    ],
    strategy: { kind: 'fixed', target: 'strong' },
  }));
  initCommittedGitRepo(repo, { 'search.js': 'export const limit = 1;\n' }, 'init');
  linkExitOneShim(join(bin, 'gh'));
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: home,
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_CACHE_HOME: join(home, '.cache'),
    SVEGA_CACHE_DIR: join(root, 'cache'),
    PATH: `${bin}${delimiter}${process.env.PATH ?? ''}`,
  };
  const run = async (...args: string[]) => runCliInProcess(
    ['--cwd', repo, '--home', home, ...args],
    { cwd: repo, env, timeoutMs: 60_000 },
  );
  const succeed = async (...args: string[]) => {
    const result = await run(...args);
    assert.equal(result.status, 0, `${args.join(' ')}\n${result.stdout}\n${result.stderr}`);
    return result.stdout;
  };
  const start = (...args: string[]) => new Promise<{ status: number | null; stderr: string }>((resolve, reject) => {
    const child = spawn(process.execPath, [cli, '--cwd', repo, '--home', home, ...args], {
      cwd: repo,
      env: { ...env, NODE_COMPILE_CACHE: join(resolveCacheRoot(), 'v8-compile-cache') },
      timeout: 60_000,
    });
    let stderr = '';
    child.stdout.resume();
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', (status) => resolve({ status, stderr }));
  });
  const stored = () => {
    const directory = join(root, 'cache', 'economics');
    if (!existsSync(directory)) return [];
    return readdirSync(directory).flatMap((file) => readFileSync(join(directory, file), 'utf8').trim().split('\n'))
      .map((line) => JSON.parse(line));
  };
  return { repo, bin, env, run, start, succeed, stored };
}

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
    await delay(600);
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
  const speedUp = 100;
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
    const now = Date.now, start = now(); Date.now = () => start + (now() - start) * 100;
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
      writeFileSync(${JSON.stringify(`${barrier}/read-`)} + process.pid, contents);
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
  assert.equal(new Set(readMarkers.map((name) => name.slice('read-'.length))).size, 2);
  assert.equal(readMarkers.length, 2);
  for (const marker of readMarkers) assert.match(readFileSync(join(barrier, marker), 'utf8'), /^(missing|empty)$/);

  const sample = [run.runId, jobId, 1, true];
  assert.deepEqual(stored().map(({ runId, jobId, attempt, passed }) => [runId, jobId, attempt, passed]), [sample, sample]);
  const [summary] = JSON.parse(await succeed('agents', 'economics', '--json')).economics;
  assert.equal(summary.totalRuns, 1);
  assert.equal(summary.passedRuns, 1);
});

test('headless job-run records every round', async (t) => {
  const { bin, run, stored } = setupRepo(t);
  linkExitOneShim(join(bin, 'claude'));

  const result = await run('job-run', 'run', '--prompt', 'Update notes', '--builder', 'cheap', '--verifier', 'strong', '--max-fix-rounds', '1');

  assert.equal(result.status, 1, result.stderr);
  assert.deepEqual(stored().map(({ attempt, passed, targetId }) => [attempt, passed, targetId]),
    [[1, false, 'cheap'], [2, false, 'cheap']]);
});

test('headless job-run records attempts when finalization fails', async (t) => {
  const { bin, run, stored } = setupRepo(t);
  writeFileSync(join(bin, 'claude'),
    '#!/bin/sh\nfor run in "$SVEGA_CACHE_DIR"/runs/*.json; do mkdir -p "${run%.json}/job-1/finalization.json"; done\nexit 1\n', { mode: 0o755 });

  const result = await run('job-run', 'run', '--prompt', 'Update notes', '--builder', 'cheap', '--verifier', 'strong', '--max-fix-rounds', '0', '--json');

  assert.equal(result.status, 1, result.stderr);
  assert.equal(JSON.parse(result.stdout).jobs[0].finalized, false);
  assert.deepEqual(stored().map(({ attempt, passed, targetId }) => [attempt, passed, targetId]), [[1, false, 'cheap']]);
});

test('headless job-run keeps each attempt and its own target model across a retry escalation', async (t) => {
  const { repo, bin, run, stored } = setupRepo(t);
  giveTargetsModels(repo, { afterFailures: 1, target: 'strong' });
  linkExitOneShim(join(bin, 'claude'));

  const result = await run('job-run', 'run', '--prompt', 'Update notes', '--builder', 'cheap', '--verifier', 'strong',
    '--allow-same-verifier', '--max-fix-rounds', '1');

  assert.equal(result.status, 1, result.stderr);
  assert.deepEqual(stored().map(({ attempt, passed, targetId, model }) => [attempt, passed, targetId, model]),
    [[1, false, 'cheap', 'vendor-small'], [2, false, 'strong', 'vendor-large']]);
});
