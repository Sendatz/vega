import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, delimiter, dirname, join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { resolveRepoStateDir } from './core/cache.js';
import { acquireLock, releaseLock } from './core/lock.js';
import { defaultWorkStorePath } from './core/work.js';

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
  const economics = (...args: string[]) => spawnSync(process.execPath,
    [cli, 'agents', 'economics', '--cwd', root, '--home', home, ...args], { env, encoding: 'utf8', timeout: 60_000 });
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

function finishedJob(repo: ReturnType<typeof setupRepo>) {
  giveTargetsModels(repo.repo);
  const run = JSON.parse(repo.succeed('job-run', 'prepare', '--prompt', 'Update notes', '--builder', 'cheap', '--verifier', 'strong', '--json'));
  const { jobId } = run.jobs[0];
  repo.succeed('job-run', 'finish', run.runId, jobId, '--verdict', 'changes-needed', '--summary', 'Not done');
  const identity = ['--run-id', String(run.runId), '--job-id', String(jobId), '--attempt', '1'];
  return { runId: String(run.runId), jobId: String(jobId), identity };
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}


function writeExercisePack(root: string): string {
  const dir = join(root, 'exercise-pack');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'svega-pack.json'), JSON.stringify({
    version: 1, id: 'fixture-exercise', name: 'fixture-exercise', scope: 'project',
    checks: [{ id: 'fixture-exercise-check', command: 'node "${packDir}/exercise.mjs"', parser: 'exit-code', evidence: 'exercise' }],
  }));
  writeFileSync(join(dir, 'exercise.mjs'), [
    "import assert from 'node:assert/strict';",
    "import { execFileSync } from 'node:child_process';",
    "import { join } from 'node:path';",
    "import { pathToFileURL } from 'node:url';",
    "const files = execFileSync('git', ['ls-files', '*.js'], { encoding: 'utf8' }).split('\\n').filter((file) => file !== '' && !/\\.test\\.js$|__tests__/.test(file));",
    "assert.ok(files.length > 0, 'fixture has no source modules to exercise');",
    "for (const file of files) {",
    "  const exported = await import(pathToFileURL(join(process.cwd(), file)).href);",
    "  assert.ok(Object.keys(exported).length > 0, `${file} exports nothing`);",
    "  if (file === 'search.js') assert.ok(Number.isInteger(exported.limit) && exported.limit >= 1, 'search.js limit export');",
    "}",
    "",
  ].join('\n'));
  return dir;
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
  git(repo, 'init', '-b', 'main');
  git(repo, 'config', 'user.name', 'Test User');
  git(repo, 'config', 'user.email', 'test@example.com');
  writeFileSync(join(repo, 'search.js'), 'export const limit = 1;\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-m', 'init');
  writeFileSync(join(bin, 'gh'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: home,
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_CACHE_HOME: join(home, '.cache'),
    SVEGA_CACHE_DIR: join(root, 'cache'),
    PATH: `${bin}${delimiter}${process.env.PATH ?? ''}`,
  };
  const run = (...args: string[]) => spawnSync(process.execPath, [cli, '--cwd', repo, '--home', home, ...args],
    { cwd: repo, env, encoding: 'utf8', timeout: 60_000 });
  const succeed = (...args: string[]) => {
    const result = run(...args);
    assert.equal(result.status, 0, `${args.join(' ')}\n${result.stdout}\n${result.stderr}`);
    return result.stdout;
  };
  const start = (...args: string[]) => new Promise<{ status: number | null; stderr: string }>((resolve, reject) => {
    const child = spawn(process.execPath, [cli, '--cwd', repo, '--home', home, ...args], { cwd: repo, env, timeout: 60_000 });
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
  succeed('pack', 'register', writeExercisePack(root), '--trust');
  return { repo, bin, env, run, start, succeed, stored };
}

test('agents economics summarizes run samples per target', (t) => {
  const { economics, write } = setup(t);
  write(JSON.stringify(samples));

  const result = economics('--samples', 'samples.json', '--json');
  assert.equal(result.status, 0, result.stderr);
  const output = JSON.parse(result.stdout);
  assert.equal(Object.hasOwn(output, 'recommendation'), false);
  const [summary] = output.economics;
  assert.equal(summary.totalRuns, 4);
  assert.equal(summary.passedRuns, 3);
  assert.equal(summary.passRate, 0.75);
  assert.equal(summary.averageCostUsd, 0.5);

  assert.match(economics('--samples', 'samples.json').stdout, /cheap\t4\t3\t75\.0%\t0\.5000\t0/);
});

test('agents economics --recommend includes a target recommendation', (t) => {
  const { economics, write } = setup(t);
  write(JSON.stringify(samples));

  const result = economics('--samples', 'samples.json', '--recommend', '--json');
  assert.equal(result.status, 0, result.stderr);
  const { recommendation } = JSON.parse(result.stdout);
  assert.equal(recommendation.target.id, 'cheap');
  assert.equal(recommendation.reason, 'fallback-none-qualified');
});

test('agents economics exits 1 with a clear error on bad input', (t) => {
  const { economics, write } = setup(t);
  const fails = (message: RegExp, ...args: string[]) => {
    const result = economics(...args);
    assert.equal(result.status, 1);
    assert.match(result.stderr, message);
  };

  fails(/not a git repository/i);
  write('{not json');
  fails(/--samples is not valid JSON/, '--samples', 'samples.json');
  write('{}');
  fails(/--samples must contain a JSON array/, '--samples', 'samples.json');
  for (const invalid of [null, { ...samples[0], passed: 'yes' }, { ...samples[0], costUsd: -1 }, { ...samples[0], escalatedFromTargetId: 1 }, { ...samples[0], model: 1 }]) {
    write(JSON.stringify([samples[0], invalid]));
    fails(/--samples entry 1 is malformed/, '--samples', 'samples.json');
  }
});

test('agents economics reads an empty repository store and select-agent --economics keeps explicit routing', (t) => {
  const { succeed } = setupRepo(t);

  assert.deepEqual(JSON.parse(succeed('agents', 'economics', '--json')), { economics: [] });
  const baseline = succeed('select-agent', '--json');
  assert.equal(succeed('select-agent', '--economics', '--json'), baseline);
  assert.equal(JSON.parse(baseline)[0].target.id, 'strong');
});

test('select-agent --economics preserves configured routing when no sample matches a configured target', (t) => {
  const { repo, succeed } = setupRepo(t);
  writeFileSync(join(repo, 'samples.json'), JSON.stringify(samples.map((sample) => ({ ...sample, targetId: 'implementer' }))));

  assert.equal(succeed('select-agent', '--economics', '--samples', 'samples.json', '--json'), succeed('select-agent', '--json'));
  assert.equal(succeed('select-agent', '--economics', '--samples', 'samples.json'), succeed('select-agent'));
});

test('select-agent --economics uses samples only when opted in without an explicit target', (t) => {
  const { repo, succeed } = setupRepo(t);
  writeFileSync(join(repo, 'samples.json'), JSON.stringify(samples.map((sample) => ({ ...sample, passed: true }))));

  const [assignment] = JSON.parse(succeed('select-agent', '--economics', '--samples', 'samples.json', '--json'));
  assert.equal(assignment.target.id, 'cheap');
  assert.equal(assignment.economicsRecommendation.reason, 'lowest-cost-qualified');
  assert.match(succeed('select-agent', '--economics', '--samples', 'samples.json'), /Economics: cheap \(lowest-cost-qualified\)/);
  assert.equal(JSON.parse(succeed('select-agent', '--samples', 'samples.json', '--json'))[0].target.id, 'strong');
  const [explicit] = JSON.parse(succeed('select-agent', '--economics', '--samples', 'samples.json', '--target', 'strong', '--json'));
  assert.equal(explicit.target.id, 'strong');
});

test('task record-review records one sample per review into the default store', (t) => {
  const { repo, env, succeed, stored } = setupRepo(t);
  succeed('task', 'add', 'Update notes', '--change', '--owner', 'cheap');
  const commonDir = realpathSync(git(repo, 'rev-parse', '--path-format=absolute', '--git-common-dir'));
  const store = JSON.parse(readFileSync(defaultWorkStorePath(resolveRepoStateDir(commonDir, env)), 'utf8'));
  const worktree: string = store.items[0].binding.worktreeRoot;
  const review = (content: string, decision: string) => {
    writeFileSync(join(worktree, 'search.js'), content);
    writeFileSync(join(worktree, 'search.test.js'), "import test from 'node:test';\ntest('search', () => {});\n");
    git(worktree, 'add', '-A');
    git(worktree, 'commit', '-m', 'update search');
    succeed('task', 'run-checks', 'task-1');
    succeed('task', 'record-review', 'task-1', decision, '--by', 'reviewer', '--evidence', 'verified');
  };

  review('export const limit = 2;\n', '--fail');
  review('export const limit = 3;\n', '--fail');
  review('export const limit = 4;\n', '--pass');

  assert.deepEqual(stored().map(({ attempt, passed, targetId }) => [attempt, passed, targetId]),
    [[1, false, 'cheap'], [2, false, 'cheap'], [3, true, 'cheap']]);
  const [summary] = JSON.parse(succeed('agents', 'economics', '--json')).economics;
  assert.equal(summary.totalRuns, 3);
  assert.equal(summary.passedRuns, 1);
});

test('job-run finish records the builder target once', (t) => {
  const { succeed, stored } = setupRepo(t);
  const run = JSON.parse(succeed('job-run', 'prepare', '--prompt', 'Update notes', '--builder', 'cheap', '--verifier', 'strong', '--json'));
  const finish = () => succeed('job-run', 'finish', run.runId, run.jobs[0].jobId, '--verdict', 'changes-needed', '--summary', 'Not done');

  finish();
  finish();

  assert.deepEqual(stored().map(({ runId, attempt, passed, targetId }) => [runId, attempt, passed, targetId]),
    [[run.runId, 1, false, 'cheap']]);
});

test('concurrent job-run finish processes record the builder target once', async (t) => {
  const { repo, env, start, succeed, stored } = setupRepo(t);
  const run = JSON.parse(succeed('job-run', 'prepare', '--prompt', 'Update notes', '--builder', 'cheap', '--verifier', 'strong', '--json'));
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
    await delay(2_000);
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
  const run = JSON.parse(succeed('job-run', 'prepare', '--prompt', 'Update notes', '--builder', 'cheap', '--verifier', 'strong', '--json'));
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
  const run = JSON.parse(succeed('job-run', 'prepare', '--prompt', 'Update notes', '--builder', 'cheap', '--verifier', 'strong', '--json'));
  const { jobId } = run.jobs[0];
  succeed('job-run', 'gate', run.runId, jobId);
  const commonDir = realpathSync(git(repo, 'rev-parse', '--path-format=absolute', '--git-common-dir'));
  const repoId = basename(dirname(resolveRepoStateDir(commonDir, env)));
  const lock = await acquireLock(join(env.SVEGA_CACHE_DIR ?? '', 'locks'), `economics-${repoId}`);
  t.after(() => releaseLock(lock));
  const barrier = join(dirname(repo), 'barrier');
  mkdirSync(barrier);
  const holdAppendsUntilBothArrive = `
    import fs from 'node:fs/promises';
    import { readdirSync, writeFileSync } from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    import { setTimeout as delay } from 'node:timers/promises';
    const now = Date.now, start = now(); Date.now = () => start + (now() - start) * 100;
    const append = fs.appendFile;
    fs.appendFile = async (path, ...rest) => {
      if (String(path).endsWith(${JSON.stringify(`${repoId}.jsonl`)})) {
        writeFileSync(${JSON.stringify(`${barrier}/`)} + process.pid, '');
        while (readdirSync(${JSON.stringify(barrier)}).length < 2) await delay(10);
      }
      return append(path, ...rest);
    };
    syncBuiltinESMExports();
  `;
  env.NODE_OPTIONS = `--import=data:text/javascript,${encodeURIComponent(holdAppendsUntilBothArrive)}`;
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

  const sample = [run.runId, jobId, 1, true];
  assert.deepEqual(stored().map(({ runId, jobId, attempt, passed }) => [runId, jobId, attempt, passed]), [sample, sample]);
  const [summary] = JSON.parse(succeed('agents', 'economics', '--json')).economics;
  assert.equal(summary.totalRuns, 1);
  assert.equal(summary.passedRuns, 1);
});

test('headless job-run records every round', (t) => {
  const { bin, run, stored } = setupRepo(t);
  writeFileSync(join(bin, 'claude'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });

  const result = run('job-run', 'run', '--prompt', 'Update notes', '--builder', 'cheap', '--verifier', 'strong', '--max-fix-rounds', '1');

  assert.equal(result.status, 1, result.stderr);
  assert.deepEqual(stored().map(({ attempt, passed, targetId }) => [attempt, passed, targetId]),
    [[1, false, 'cheap'], [2, false, 'cheap']]);
});

test('job-run finish rejects a dangling economics store symlink into the worktree', (t) => {
  const { repo, env, run, succeed } = setupRepo(t);
  const prepared = JSON.parse(succeed('job-run', 'prepare', '--prompt', 'Update notes', '--builder', 'cheap', '--verifier', 'strong', '--json'));
  const commonDir = realpathSync(git(repo, 'rev-parse', '--path-format=absolute', '--git-common-dir'));
  const repoId = basename(dirname(resolveRepoStateDir(commonDir, env)));
  const directory = join(env.SVEGA_CACHE_DIR ?? '', 'economics');
  mkdirSync(directory, { recursive: true });
  const target = join(repo, 'leaked.jsonl');
  symlinkSync(target, join(directory, `${repoId}.jsonl`));

  const result = run('job-run', 'finish', prepared.runId, prepared.jobs[0].jobId, '--verdict', 'changes-needed', '--summary', 'Not done');

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /Economics store path .* must be a regular file\./);
  assert.equal(existsSync(target), false);
});

test('headless job-run records attempts when finalization fails', (t) => {
  const { bin, run, stored } = setupRepo(t);
  writeFileSync(join(bin, 'claude'),
    '#!/bin/sh\nfor run in "$SVEGA_CACHE_DIR"/runs/*.json; do mkdir -p "${run%.json}/job-1/finalization.json"; done\nexit 1\n', { mode: 0o755 });

  const result = run('job-run', 'run', '--prompt', 'Update notes', '--builder', 'cheap', '--verifier', 'strong', '--max-fix-rounds', '0', '--json');

  assert.equal(result.status, 1, result.stderr);
  assert.equal(JSON.parse(result.stdout).jobs[0].finalized, false);
  assert.deepEqual(stored().map(({ attempt, passed, targetId }) => [attempt, passed, targetId]), [[1, false, 'cheap']]);
});

test('task record-review stores the task model apart from its owner and the reviewer', (t) => {
  const { repo, env, succeed, stored } = setupRepo(t);
  succeed('task', 'add', 'Update notes', '--change', '--owner', 'cheap', '--model', 'vendor-large');
  succeed('task', 'add', 'Update docs', '--change', '--owner', 'cheap');
  const commonDir = realpathSync(git(repo, 'rev-parse', '--path-format=absolute', '--git-common-dir'));
  const store = JSON.parse(readFileSync(defaultWorkStorePath(resolveRepoStateDir(commonDir, env)), 'utf8'));
  for (const [index, { id, binding }] of store.items.entries()) {
    writeFileSync(join(binding.worktreeRoot, 'search.js'), `export const limit = ${index + 2};\n`);
    writeFileSync(join(binding.worktreeRoot, 'search.test.js'), "import test from 'node:test';\ntest('search', () => {});\n");
    git(binding.worktreeRoot, 'add', '-A');
    git(binding.worktreeRoot, 'commit', '-m', 'update search');
    succeed('task', 'run-checks', id);
    succeed('task', 'record-review', id, '--fail', '--by', 'reviewer', '--evidence', 'verified');
  }

  assert.deepEqual(stored().map(({ targetId, model }) => [targetId, model]),
    [['cheap', 'vendor-large'], ['cheap', undefined]]);
});

test('job-run finish records the builder target model, not the verifier model', (t) => {
  const { repo, succeed, stored } = setupRepo(t);
  giveTargetsModels(repo);
  const run = JSON.parse(succeed('job-run', 'prepare', '--prompt', 'Update notes', '--builder', 'cheap', '--verifier', 'strong', '--json'));

  succeed('job-run', 'finish', run.runId, run.jobs[0].jobId, '--verdict', 'changes-needed', '--summary', 'Not done');

  assert.deepEqual(stored().map(({ targetId, model }) => [targetId, model]), [['cheap', 'vendor-small']]);
});

test('headless job-run keeps each attempt and its own target model across a retry escalation', (t) => {
  const { repo, bin, run, stored } = setupRepo(t);
  giveTargetsModels(repo, { afterFailures: 1, target: 'strong' });
  writeFileSync(join(bin, 'claude'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });

  const result = run('job-run', 'run', '--prompt', 'Update notes', '--builder', 'cheap', '--verifier', 'strong',
    '--allow-same-verifier', '--max-fix-rounds', '1');

  assert.equal(result.status, 1, result.stderr);
  assert.deepEqual(stored().map(({ attempt, passed, targetId, model }) => [attempt, passed, targetId, model]),
    [[1, false, 'cheap', 'vendor-small'], [2, false, 'strong', 'vendor-large']]);
});

test('agents record-cost prices a recorded attempt and a rerun keeps the run count', (t) => {
  const fixture = setupRepo(t);
  const { identity } = finishedJob(fixture);
  const { succeed, stored } = fixture;

  succeed('agents', 'record-cost', ...identity, '--cost-usd', '0.25');
  succeed('agents', 'record-cost', ...identity, '--cost-usd', '0.25');

  assert.equal(stored().length, 2);
  const [summary] = JSON.parse(succeed('agents', 'economics', '--json')).economics;
  assert.deepEqual([summary.totalRuns, summary.costSampleCount, summary.totalCostUsd], [1, 1, 0.25]);
});

test('agents record-cost rejects loose or out-of-range numbers and unknown attempts without writing', (t) => {
  const fixture = setupRepo(t);
  const { runId, jobId, identity } = finishedJob(fixture);
  const { run, stored } = fixture;
  const before = stored();
  const fails = (message: RegExp, ...args: string[]) => {
    const result = run('agents', 'record-cost', ...args);
    assert.equal(result.status, 1, `${args.join(' ')}\n${result.stdout}`);
    assert.match(result.stderr, message, args.join(' '));
  };

  const huge = '9'.repeat(400);
  const vanishing = `0.${'0'.repeat(400)}1`;
  for (const cost of ['', ' ', ' 1', '1 ', '1e3', '0x10', '.5', '1.', '+1', '-1', 'NaN', 'Infinity', huge, vanishing]) {
    fails(/--cost-usd/, ...identity, `--cost-usd=${cost}`);
  }
  for (const attempt of ['0', '', ' 1', '1.0', '1e0', '-1', huge]) {
    fails(/--attempt/, '--run-id', runId, '--job-id', jobId, `--attempt=${attempt}`, '--cost-usd', '1');
  }
  fails(/--run-id is required/, '--job-id', jobId, '--attempt', '1', '--cost-usd', '1');
  fails(/--job-id is required/, '--run-id', runId, '--job-id', ' ', '--attempt', '1', '--cost-usd', '1');
  fails(/No economics sample/, '--run-id', runId, '--job-id', jobId, '--attempt', '2', '--cost-usd', '1');

  assert.deepEqual(stored(), before);
});

test('agents record-cost flags are rejected everywhere else, before or after the subcommand', (t) => {
  const { run } = setupRepo(t);
  const flags = [['--run-id', 'r'], ['--job-id', 'j'], ['--attempt', '1'], ['--cost-usd', '1']];
  const commands = [['init'], ['list'], ['economics'], ['use', 'cheap'], ['compare', '--input', 'x.json'], []];

  for (const [name = '', value = ''] of flags) {
    for (const command of commands) {
      for (const args of [['agents', ...command, name, value], ['agents', name, value, ...command]]) {
        const result = run(...args);
        assert.equal(result.status, 1, `${args.join(' ')}\n${result.stdout}`);
        assert.match(result.stderr, new RegExp(`Unknown option '${name}'`), args.join(' '));
      }
    }
  }
  for (const extra of [['--samples', 'x.json'], ['--recommend']]) {
    const result = run('agents', 'record-cost', ...extra);
    assert.equal(result.status, 1);
    assert.match(result.stderr, new RegExp(`Unknown option '${extra[0]}'`));
  }
});

test('concurrent agents record-cost writers wait for the store lock and only one amount wins', async (t) => {
  const fixture = setupRepo(t);
  const { identity } = finishedJob(fixture);
  const { repo, env, start, stored } = fixture;
  const commonDir = realpathSync(git(repo, 'rev-parse', '--path-format=absolute', '--git-common-dir'));
  const repoId = basename(dirname(resolveRepoStateDir(commonDir, env)));
  const lock = await acquireLock(join(env.SVEGA_CACHE_DIR ?? '', 'locks'), `economics-${repoId}`);
  let pending;
  try {
    pending = Promise.all(['0.25', '0.75'].map((cost) => start('agents', 'record-cost', ...identity, '--cost-usd', cost)));
    await delay(2_000);
    assert.equal(stored().length, 1);
  } finally {
    await releaseLock(lock);
  }

  const results = await pending;
  assert.deepEqual(results.map(({ status }) => status).sort(), [0, 1]);
  assert.match(results.map(({ stderr }) => stderr).join(''), /already has a different cost/);
  assert.equal(stored().length, 2);
});

test('agents economics text shows unknown and partial costs instead of zero', (t) => {
  const { economics, write } = setup(t);
  const unpriced = samples.map(({ costUsd: _costUsd, ...sample }) => sample);
  const text = () => {
    const result = economics('--samples', 'samples.json');
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  };

  write(JSON.stringify(unpriced));
  assert.match(text(), /^cheap\t4\t3\t75\.0%\tunknown\t0$/m);

  write(JSON.stringify([samples[0], ...unpriced.slice(1)]));
  assert.match(text(), /^cheap\t4\t3\t75\.0%\t0\.5000 \(partial: 1\/4 priced\)\t0$/m);
});

test('agents economics reports paid counts and completeness per actual model', (t) => {
  const { economics, write } = setup(t);
  write(JSON.stringify(samples.map(({ costUsd, ...sample }, index) => ({
    ...sample, ...(index < 2 ? { model: 'vendor-large', costUsd } : index === 2 ? { model: 'vendor-large' } : {}),
  }))));

  const text = economics('--samples', 'samples.json');
  assert.equal(text.status, 0, text.stderr);
  assert.match(text.stdout, /^model\truns\tpassed\tpriced\tcost \(USD\)$/m);
  assert.match(text.stdout, /^vendor-large\t3\t3\t2\/3\tunknown \(partial: 1\.0000 from priced runs\)$/m);
  assert.match(text.stdout, /^not specified\t1\t0\t0\/1\tunknown$/m);

  const { models } = JSON.parse(economics('--samples', 'samples.json', '--json').stdout);
  assert.deepEqual(models.map(({ model, pricedRuns, unpricedRuns, totalCostUsd }: Record<string, unknown>) =>
    [model, pricedRuns, unpricedRuns, totalCostUsd]), [['vendor-large', 2, 1, null], [null, 0, 1, null]]);
});

test('agents record-cost rejects a repeated flag before writing', (t) => {
  const fixture = setupRepo(t);
  const { runId, jobId, identity } = finishedJob(fixture);
  const { run, stored } = fixture;
  const before = stored();
  const once = [...identity, '--cost-usd', '1'];

  for (const [name, again] of [
    ['run-id', ['--run-id', runId]],
    ['job-id', [`--job-id=${jobId}`]],
    ['attempt', ['--attempt', '2']],
    ['cost-usd', ['--cost-usd=2']],
  ] as const) {
    const result = run('agents', 'record-cost', ...once, ...again);
    assert.equal(result.status, 1, `${name}\n${result.stdout}`);
    assert.match(result.stderr, new RegExp(`--${name} may be given only once`));
  }

  assert.deepEqual(stored(), before);
});

test('agents record-cost rejects a stray operand before writing', (t) => {
  const fixture = setupRepo(t);
  const { identity } = finishedJob(fixture);
  const { repo, run, succeed, stored } = fixture;
  const directory = join(dirname(repo), 'cache', 'economics');
  const bytes = () => readdirSync(directory).map((file) => [file, readFileSync(join(directory, file), 'base64')]);
  const before = bytes();

  for (const stray of [
    ['--cost-usd', '0', '25'],
    ['--cost-usd', '0.25', 'extra'],
    ['--cost-usd', '0.25', '--', 'extra'],
    ['--cost-usd', '0.25', ''],
  ]) {
    const result = run('agents', 'record-cost', ...identity, ...stray);
    assert.equal(result.status, 1, `${JSON.stringify(stray)}\n${result.stdout}`);
    assert.match(result.stderr, /Unexpected argument/, JSON.stringify(stray));
    assert.deepEqual(bytes(), before, JSON.stringify(stray));
  }

  succeed('agents', 'record-cost', ...identity, '--cost-usd', '0.25');
  assert.deepEqual(stored().flatMap(({ costUsd }) => costUsd ?? []), [0.25]);
});

test('agents record-cost rejects a decimal it cannot store exactly', (t) => {
  const fixture = setupRepo(t);
  const { identity } = finishedJob(fixture);
  const { run, stored } = fixture;
  const before = stored();

  for (const cost of ['9007199254740991.1', '0.1000000000000000000001', '1.00000000000000001', '007', `0.${'0'.repeat(400)}1`]) {
    const result = run('agents', 'record-cost', ...identity, `--cost-usd=${cost}`);
    assert.equal(result.status, 1, `${cost}\n${result.stdout}`);
    assert.match(result.stderr, /--cost-usd must be a plain nonnegative decimal/);
  }
  assert.deepEqual(stored(), before);
});

test('agents record-cost accepts decimals that round-trip, including tiny ones and trailing zeros', (t) => {
  const fixture = setupRepo(t);
  const { succeed, stored } = fixture;

  for (const [cost, expected] of [
    ['0', 0], ['0.0', 0], ['0.1', 0.1], ['0.50', 0.5], ['10.00', 10], ['100', 100],
    ['0.0000001', 1e-7], ['0.000000150', 1.5e-7], ['9007199254740991', 9007199254740991],
  ] as const) {
    const { identity } = finishedJob(fixture);
    succeed('agents', 'record-cost', ...identity, '--cost-usd', cost);
    assert.equal(stored().at(-1)?.costUsd, expected, cost);
  }
});

test('a recommendation with incomplete price coverage says no cost advantage is proven', (t) => {
  const { repo, succeed } = setupRepo(t);
  const history = (costs: readonly (number | undefined)[], targetId: string) => costs.map((costUsd, index) => ({
    runId: `${targetId}-${index}`, targetId, passed: true, timestamp: '2026-01-01T00:00:00Z',
    ...(costUsd === undefined ? {} : { costUsd }),
  }));
  const write = (cheap: readonly (number | undefined)[]) => writeFileSync(join(repo, 'samples.json'),
    JSON.stringify([...history(cheap, 'cheap'), ...history([0.02, 0.02, 0.02], 'strong')]));
  const report = () => succeed('agents', 'economics', '--recommend', '--samples', 'samples.json');
  const selection = () => succeed('select-agent', '--economics', '--samples', 'samples.json');

  for (const [cheap, coverage] of [[[undefined, undefined, undefined], '0/3'], [[0.01, undefined, undefined], '1/3']] as const) {
    write(cheap);
    const note = `(lowest-cost-qualified); no proven cost advantage (priced runs: cheap ${coverage}, strong 3/3)`;
    assert.ok(report().includes(`Recommended: cheap ${note}`), report());
    assert.ok(selection().includes(`Economics: cheap ${note}`), selection());
    const { recommendation } = JSON.parse(succeed('agents', 'economics', '--recommend', '--samples', 'samples.json', '--json'));
    assert.equal(recommendation.reason, 'lowest-cost-qualified');
  }

  write([0.01, 0.01, 0.01]);
  assert.match(report(), /^Recommended: cheap \(lowest-cost-qualified\)$/m);
  assert.doesNotMatch(selection(), /no proven cost advantage/);
});
