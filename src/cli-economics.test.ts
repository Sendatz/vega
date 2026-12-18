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
import { tryCommitAllLooseSync } from './core/git.js';
import { acquireLock, releaseLock } from './core/lock.js';
import { defaultWorkStorePath } from './core/work.js';
import { economicsSamplesPath } from './core/economics-store.js';

const cli = fileURLToPath(new URL('./cli.js', import.meta.url));

const samples = [true, true, true, false].map((passed, index) => ({
  runId: `run-${index}`, targetId: 'cheap', passed, timestamp: `2026-01-0${index + 1}T00:00:00Z`, costUsd: 0.5,
}));

function setup(t: test.TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'svega-economics-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, 'home');
  const configDir = join(home, '.config', 'svega');
  mkdirSync(configDir, { recursive: true });
  writeFileSync(join(configDir, 'agents.json'), JSON.stringify({
    version: 1,
    targets: [{ id: 'cheap', harness: 'claude', costTier: 'low' }],
    strategy: { kind: 'fixed', target: 'cheap' },
  }));
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: home,
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_CACHE_HOME: join(home, '.cache'),
    SVEGA_CACHE_DIR: join(root, 'cache'),
  };
  const economics = async (...args: string[]) => runCliInProcess(
    ['agents', 'economics', '--cwd', root, '--home', home, ...args],
    { cwd: root, env, timeoutMs: 60_000 },
  );
  const write = (content: string) => writeFileSync(join(root, 'samples.json'), content);
  return { economics, write };
}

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

test('agents economics summarizes run samples per target', async (t) => {
  const { economics, write } = setup(t);
  write(JSON.stringify(samples));

  const result = await economics('--samples', 'samples.json', '--json');
  assert.equal(result.status, 0, result.stderr);
  const output = JSON.parse(result.stdout);
  assert.equal(Object.hasOwn(output, 'recommendation'), false);
  const [summary] = output.economics;
  assert.equal(summary.totalRuns, 4);
  assert.equal(summary.passedRuns, 3);
  assert.equal(summary.passRate, 0.75);
  assert.equal(summary.averageCostUsd, 0.5);

  assert.match((await economics('--samples', 'samples.json')).stdout, /cheap\t4\t3\t75\.0%\t0\.5000\t0/);
});

test('agents economics --recommend includes a target recommendation', async (t) => {
  const { economics, write } = setup(t);
  write(JSON.stringify(samples));

  const result = await economics('--samples', 'samples.json', '--recommend', '--json');
  assert.equal(result.status, 0, result.stderr);
  const { recommendation } = JSON.parse(result.stdout);
  assert.equal(recommendation.target.id, 'cheap');
  assert.equal(recommendation.reason, 'fallback-none-qualified');
});

test('agents economics exits 1 with a clear error on bad input', async (t) => {
  const { economics, write } = setup(t);
  const fails = async (message: RegExp, ...args: string[]) => {
    const result = await economics(...args);
    assert.equal(result.status, 1);
    assert.match(result.stderr, message);
  };

  await fails(/not a git repository/i);
  write('{not json');
  await fails(/--samples is not valid JSON/, '--samples', 'samples.json');
  write('{}');
  await fails(/--samples must contain a JSON array/, '--samples', 'samples.json');
  for (const invalid of [null, { ...samples[0], passed: 'yes' }, { ...samples[0], costUsd: -1 }, { ...samples[0], escalatedFromTargetId: 1 }, { ...samples[0], model: 1 }]) {
    write(JSON.stringify([samples[0], invalid]));
    await fails(/--samples entry 1 is malformed/, '--samples', 'samples.json');
  }
});

test('agents economics reads an empty repository store and select-agent --economics keeps explicit routing', async (t) => {
  const { succeed } = setupRepo(t);

  assert.deepEqual(JSON.parse(await succeed('agents', 'economics', '--json')), { economics: [] });
  const baseline = await succeed('select-agent', '--json');
  assert.equal(await succeed('select-agent', '--economics', '--json'), baseline);
  assert.equal(JSON.parse(baseline)[0].target.id, 'strong');
});

test('select-agent --economics preserves configured routing when no sample matches a configured target', async (t) => {
  const { repo, succeed } = setupRepo(t);
  writeFileSync(join(repo, 'samples.json'), JSON.stringify(samples.map((sample) => ({ ...sample, targetId: 'implementer' }))));

  assert.equal(await succeed('select-agent', '--economics', '--samples', 'samples.json', '--json'), await succeed('select-agent', '--json'));
  assert.equal(await succeed('select-agent', '--economics', '--samples', 'samples.json'), await succeed('select-agent'));
});

test('select-agent --economics uses samples only when opted in without an explicit target', async (t) => {
  const { repo, succeed } = setupRepo(t);
  writeFileSync(join(repo, 'samples.json'), JSON.stringify(samples.map((sample) => ({ ...sample, passed: true }))));

  const [assignment] = JSON.parse(await succeed('select-agent', '--economics', '--samples', 'samples.json', '--json'));
  assert.equal(assignment.target.id, 'cheap');
  assert.equal(assignment.economicsRecommendation.reason, 'lowest-cost-qualified');
  assert.match(await succeed('select-agent', '--economics', '--samples', 'samples.json'), /Economics: cheap \(lowest-cost-qualified\)/);
  assert.equal(JSON.parse(await succeed('select-agent', '--samples', 'samples.json', '--json'))[0].target.id, 'strong');
  const [explicit] = JSON.parse(await succeed('select-agent', '--economics', '--samples', 'samples.json', '--target', 'strong', '--json'));
  assert.equal(explicit.target.id, 'strong');
});

const searchLimitTapProbe = `PATH=/usr/bin:/bin
if grep -Eq '^export const limit = [1-9][0-9]*;$' search.js; then
  printf "TAP version 13\\n# Subtest: search limit is a positive integer\\nok 1 - search limit is a positive integer\\n  ---\\n  duration_ms: 0.1\\n  type: 'test'\\n  ...\\n1..1\\n# tests 1\\n# suites 0\\n# pass 1\\n# fail 0\\n# cancelled 0\\n# skipped 0\\n# todo 0\\n"
  exit 0
else
  printf "TAP version 13\\n# Subtest: search limit is a positive integer\\nnot ok 1 - search limit is a positive integer\\n  ---\\n  duration_ms: 0.1\\n  type: 'test'\\n  failureType: 'testCodeFailure'\\n  error: 'invalid limit'\\n  code: 'ERR_ASSERTION'\\n  ...\\n1..1\\n# tests 1\\n# suites 0\\n# pass 0\\n# fail 1\\n# cancelled 0\\n# skipped 0\\n# todo 0\\n"
  exit 1
fi`;

async function registerSearchLimitProbe(succeed: (...args: string[]) => Promise<string>, id: string) {
  if (process.platform !== 'win32') {
    await succeed('task', 'reproduce', id, '--accept-passing-base', '--', '/bin/sh', '-c', searchLimitTapProbe);
    return;
  }
  await succeed('task', 'reproduce', id, '--accept-passing-base', '--', process.execPath, '-e', `
    require('node:test')('search limit is a positive integer', async () => {
      const { limit } = await import('./search.js');
      require('node:assert/strict').ok(Number.isInteger(limit) && limit > 0);
    });
  `);
}

test('task record-review records one sample per review into the default store', async (t) => {
  const { repo, env, succeed, stored } = setupRepo(t);
  await succeed('task', 'add', 'Update notes', '--change', '--owner', 'cheap');
  await registerSearchLimitProbe(succeed, 'task-1');
  const commonDir = realpathSync(git(repo, 'rev-parse', '--path-format=absolute', '--git-common-dir'));
  const store = JSON.parse(readFileSync(defaultWorkStorePath(resolveRepoStateDir(commonDir, env)), 'utf8'));
  const worktree: string = store.items[0].binding.worktreeRoot;
  const review = async (content: string, decision: string) => {
    writeFileSync(join(worktree, 'search.js'), content);
    writeFileSync(join(worktree, 'search.test.js'), "import test from 'node:test';\ntest('search', () => {});\n");
    if (tryCommitAllLooseSync(worktree, { message: 'update search' }) === undefined) {
      git(worktree, 'add', '-A');
      git(worktree, 'commit', '-m', 'update search');
    }
    await succeed('task', 'run-checks', 'task-1');
    await succeed('task', 'record-review', 'task-1', decision, '--by', 'reviewer', '--evidence', 'verified');
  };

  await review('export const limit = 2;\n', '--fail');
  await review('export const limit = 3;\n', '--fail');
  await review('export const limit = 4;\n', '--pass');

  assert.deepEqual(stored().map(({ attempt, passed, targetId }) => [attempt, passed, targetId]),
    [[1, false, 'cheap'], [2, false, 'cheap'], [3, true, 'cheap']]);
  const [summary] = JSON.parse(await succeed('agents', 'economics', '--json')).economics;
  assert.equal(summary.totalRuns, 3);
  assert.equal(summary.passedRuns, 1);
});

test('job-run finish records the builder target once', async (t) => {
  const { succeed, stored } = setupRepo(t);
  const run = JSON.parse(await succeed('job-run', 'prepare', '--prompt', 'Update notes', '--builder', 'cheap', '--verifier', 'strong', '--json'));
  const finish = () => succeed('job-run', 'finish', run.runId, run.jobs[0].jobId, '--verdict', 'changes-needed', '--summary', 'Not done');

  await finish();
  await finish();

  assert.deepEqual(stored().map(({ runId, attempt, passed, targetId }) => [runId, attempt, passed, targetId]),
    [[run.runId, 1, false, 'cheap']]);
});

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

test('job-run finish rejects a dangling economics store symlink into the worktree', async (t) => {
  const { repo, env, run, succeed } = setupRepo(t);
  const prepared = JSON.parse(await succeed('job-run', 'prepare', '--prompt', 'Update notes', '--builder', 'cheap', '--verifier', 'strong', '--json'));
  const commonDir = realpathSync(git(repo, 'rev-parse', '--path-format=absolute', '--git-common-dir'));
  const repoId = basename(dirname(resolveRepoStateDir(commonDir, env)));
  const directory = join(env.SVEGA_CACHE_DIR ?? '', 'economics');
  mkdirSync(directory, { recursive: true });
  const target = join(repo, 'leaked.jsonl');
  symlinkSync(target, join(directory, `${repoId}.jsonl`));

  const result = await run('job-run', 'finish', prepared.runId, prepared.jobs[0].jobId, '--verdict', 'changes-needed', '--summary', 'Not done');

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /Economics store path .* must be a regular file\./);
  assert.equal(existsSync(target), false);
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

test('task record-review stores the task model apart from its owner and the reviewer', async (t) => {
  const { repo, env, succeed, stored } = setupRepo(t);
  await succeed('task', 'add', 'Update notes', '--change', '--owner', 'cheap', '--model', 'vendor-large');
  await succeed('task', 'add', 'Update docs', '--change', '--owner', 'cheap');
  const commonDir = realpathSync(git(repo, 'rev-parse', '--path-format=absolute', '--git-common-dir'));
  const store = JSON.parse(readFileSync(defaultWorkStorePath(resolveRepoStateDir(commonDir, env)), 'utf8'));
  for (const [index, { id, binding }] of store.items.entries()) {
    await registerSearchLimitProbe(succeed, id);
    writeFileSync(join(binding.worktreeRoot, 'search.js'), `export const limit = ${index + 2};\n`);
    writeFileSync(join(binding.worktreeRoot, 'search.test.js'), "import test from 'node:test';\ntest('search', () => {});\n");
    if (tryCommitAllLooseSync(binding.worktreeRoot, { message: 'update search' }) === undefined) {
      git(binding.worktreeRoot, 'add', '-A');
      git(binding.worktreeRoot, 'commit', '-m', 'update search');
    }
    await succeed('task', 'run-checks', id);
    await succeed('task', 'record-review', id, '--fail', '--by', 'reviewer', '--evidence', 'verified');
  }

  assert.deepEqual(stored().map(({ targetId, model }) => [targetId, model]),
    [['cheap', 'vendor-large'], ['cheap', undefined]]);
});

test('job-run finish records the builder target model, not the verifier model', async (t) => {
  const { repo, succeed, stored } = setupRepo(t);
  giveTargetsModels(repo);
  const run = JSON.parse(await succeed('job-run', 'prepare', '--prompt', 'Update notes', '--builder', 'cheap', '--verifier', 'strong', '--json'));

  await succeed('job-run', 'finish', run.runId, run.jobs[0].jobId, '--verdict', 'changes-needed', '--summary', 'Not done');

  assert.deepEqual(stored().map(({ targetId, model }) => [targetId, model]), [['cheap', 'vendor-small']]);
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
