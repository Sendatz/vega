import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { ensureDir, prospectivePath, resolveCacheRoot } from '../../dist/core/cache.js';
import { readCommittedSources } from '../../dist/core/committed-sources.js';
import { withAmbientEnv } from '../../dist/core/signing-env.js';
import { assessReproResults } from '../../dist/runners/repro-results.js';
import { prepareReproSnapshot } from '../../dist/runners/repro-snapshot.js';
import { acceptanceName, acceptanceSource, base, cases, regressionName } from './cases.mjs';

const checkout = realpathSync(fileURLToPath(new URL('../../', import.meta.url)));
const cli = join(checkout, 'dist', 'cli.js');
const command = ['npm', 'test'];
const paths = {
  implementation: 'calc.mjs',
  regression: 'spec/calc.test.mjs',
  helper: 'spec/helper.mjs',
  acceptance: 'spec/signed.test.mjs',
};
const fixedPaths = new Set([...Object.values(paths), 'package.json']);
const gitSafety = ['core.hooksPath=/dev/null', 'commit.gpgSign=false', 'gc.auto=0', 'maintenance.auto=false']
  .flatMap((setting) => ['-c', setting]);

const interruptStatus = { SIGHUP: 129, SIGINT: 130, SIGTERM: 143 };

const sha256 = (data) => createHash('sha256').update(data).digest('hex');

function isInside(parent, child) {
  const { dev, ino } = statSync(parent, { bigint: true });
  for (let path = child; ; path = dirname(path)) {
    if (existsSync(path)) {
      const found = statSync(path, { bigint: true });
      if (found.dev === dev && found.ino === ino) return true;
    }
    if (path === dirname(path)) return false;
  }
}

function createEnvironment(root) {
  const [home, tmp] = ['home', 'tmp'].map((name) => join(root, name));
  for (const dir of [home, tmp]) mkdirSync(dir);
  return {
    PATH: [dirname(process.execPath), '/usr/bin', '/bin'].join(delimiter),
    HOME: home,
    TMPDIR: tmp,
    LANG: 'C',
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_CACHE_HOME: join(home, '.cache'),
    SVEGA_CACHE_DIR: join(root, 'cache'),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_ATTR_NOSYSTEM: '1',
    GIT_TERMINAL_PROMPT: '0',
    GIT_AUTHOR_NAME: 'Example',
    GIT_AUTHOR_EMAIL: 'example@example.invalid',
    GIT_AUTHOR_DATE: '2000-01-01T00:00:00Z',
    GIT_COMMITTER_NAME: 'Example',
    GIT_COMMITTER_EMAIL: 'example@example.invalid',
    GIT_COMMITTER_DATE: '2000-01-01T00:00:00Z',
    npm_config_offline: 'true',
    npm_config_update_notifier: 'false',
    npm_config_cache: join(root, 'npm-cache'),
    npm_config_userconfig: join(home, 'user-npmrc'),
    npm_config_globalconfig: join(home, 'global-npmrc'),
  };
}

function writeFiles(dir, files) {
  for (const [path, text] of Object.entries(files)) {
    if (!fixedPaths.has(path)) throw new Error(`Unexpected fixture path: ${path}`);
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
}

function launch(executable, args, cwd, env) {
  const { status, signal, error, stdout, stderr } = spawnSync(executable, args, {
    cwd,
    env,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 60_000,
    killSignal: 'SIGKILL',
    maxBuffer: 4 * 1024 * 1024,
  });
  const timedOut = error?.code === 'ETIMEDOUT';
  const truncated = error?.code === 'ENOBUFS';
  if (error && !timedOut && !truncated) throw error;
  return { exitCode: status, signal, timedOut, stdoutTruncated: truncated, stderrTruncated: truncated, stdout, stderr };
}

function createRepository(repo, env) {
  mkdirSync(repo);
  const git = (...args) => {
    const run = launch('git', [...gitSafety, ...args], repo, env);
    if (run.exitCode !== 0) throw new Error(`git ${args[0]} failed: ${run.stderr.trim()}`);
    return run.stdout.trim();
  };
  const commit = (files) => {
    writeFiles(repo, files);
    git('add', '--', ...Object.keys(files));
    git('commit', '-q', '-m', 'Synthetic example');
    return git('rev-parse', 'HEAD');
  };
  git('init', '-q', '-b', 'main', '--template=');
  return { git, commit };
}

function runTask(repo, env, ...args) {
  const run = launch(process.execPath, [cli, 'task', ...args], repo, env);
  if (run.signal !== null || run.timedOut || run.stdoutTruncated) throw new Error(`task ${args[0]} did not finish`);
  try {
    return { exitCode: run.exitCode, ...JSON.parse(run.stdout) };
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    throw new Error(`task ${args[0]} exited ${run.exitCode} without a JSON report: ${run.stderr.trim()}`);
  }
}

function recordTask(entry, repo, env) {
  const { git, commit } = createRepository(repo, env);
  const baseSha = commit(base);
  git('checkout', '-q', '-b', 'candidate');
  const added = runTask(repo, env, 'add', 'Synthetic example', '--bug', '--base', 'main', '--owner', 'example',
    '--branch', 'candidate', '--worktree', repo, '--json');
  if (added.exitCode !== 0) throw new Error('task add failed');
  const { id } = added.item;
  const original = runTask(repo, env, 'reproduce', id, '--json', '--', ...command);
  if (original.exitCode !== 0 || !original.item?.repro) {
    throw new Error(`task reproduce recorded no proof: ${original.error ?? `exit ${original.exitCode}`}`);
  }
  const { stdoutPath, stderrPath } = original.artifacts;
  if (!readFileSync(stdoutPath, 'utf8').split('\n').includes(`not ok 1 - ${regressionName}`)) {
    throw new Error(`npm test did not report the original test failure: ${readFileSync(stderrPath, 'utf8').trim()}`);
  }
  const headSha = commit(entry.after);
  const treeSha = git('rev-parse', 'HEAD^{tree}');
  const checked = runTask(repo, env, 'run-checks', id, '--json');
  return { id, original, checked, target: { baseSha, headSha, treeSha, command, isolated: false } };
}

function recordGap({ id, original, checked }) {
  const { exitCode, item, outcome } = checked;
  if (exitCode !== 0 || outcome?.passed !== true) return `task checks failed: ${outcome?.reason ?? `exit ${exitCode}`}`;
  if (item.id !== id || original.item.id !== id) return 'task-mismatch';
  if (!isDeepStrictEqual(item.repro, original.item.repro)) return 'repro-record-mismatch';
  if (!item.gate || !isDeepStrictEqual(item.gate, outcome.proof)) return 'gate-record-mismatch';
  return undefined;
}

function approveFixture(entry, { baseSha, headSha }) {
  const intended = { ...base, ...entry.after };
  const source = (path, text) => ({ path, sha256: sha256(text) });
  const manifest = Buffer.from(JSON.stringify({
    version: 1,
    baseSha,
    headSha,
    command,
    isolated: false,
    implementation: source(paths.implementation, intended[paths.implementation]),
    helper: source(paths.helper, base[paths.helper]),
    regression: { ...source(paths.regression, base[paths.regression]), name: regressionName },
    acceptance: { ...source(paths.acceptance, acceptanceSource), name: acceptanceName },
  }));
  return { manifest, approvedSha256: sha256(manifest) };
}

async function verify(input, { root, repo, env }) {
  let reads = 0;
  let launches = 0;
  const read = (sha, files) => {
    reads += 1;
    return withAmbientEnv(env, () => readCommittedSources(repo, sha, files));
  };
  const execute = (role, files, testPath) => {
    const dir = mkdtempSync(join(root, `${role}-`));
    writeFiles(dir, files);
    launches += 1;
    return launch(process.execPath, ['--test', '--test-reporter=tap', testPath], dir, env);
  };
  const snapshot = await prepareReproSnapshot({ ...input, read });
  if (snapshot.kind === 'hold') return { result: snapshot, runs: {}, reads, launches };

  const { implementation, regression, helper, acceptance } = paths;
  const oldTest = { [regression]: snapshot.regression, [helper]: snapshot.helper };
  const candidate = { [implementation]: snapshot.implementation };
  const runs = {
    before: execute('before', { [implementation]: snapshot.baseImplementation, ...oldTest }, regression),
    regression: execute('regression', { ...candidate, ...oldTest }, regression),
    acceptance: execute('acceptance', { ...candidate, [acceptance]: snapshot.acceptance }, acceptance),
  };
  return { result: assessReproResults({ regressionName, acceptanceName, ...runs }), runs, reads, launches };
}

async function exerciseControls(input, context) {
  const { gate, target } = input;
  const variants = [
    ['approval-missing', { approvedSha256: undefined }],
    ['gate-stale', { gate: { ...gate, headSha: target.baseSha } }],
    ['identity-mismatch', { target: { ...target, headSha: target.baseSha } }],
  ];
  const controls = [];
  for (const [expected, change] of variants) {
    const { result, reads, launches } = await verify({ ...input, ...change }, context);
    const held = result.kind === 'hold' && result.reason === expected && reads === 0 && launches === 0;
    controls.push({ expected, held, kind: result.kind, reason: result.reason, reads, launches });
  }
  return controls;
}

function describeRun({ exitCode, signal, timedOut, stdoutTruncated, stdout, stderr }) {
  const points = stdout.split('\n').filter((line) => /^(?:not )?ok \d/.test(line));
  return { exitCode, signal, timedOut, truncated: stdoutTruncated, points, stderr };
}

async function observeCase(entry, root) {
  const env = createEnvironment(root);
  const repo = join(root, 'repo');
  const recorded = recordTask(entry, repo, env);
  const { checked, target } = recorded;
  const row = {
    id: entry.id,
    label: entry.label,
    taskPassed: checked.outcome?.passed === true,
    base: target.baseSha,
    head: target.headSha,
    tree: target.treeSha,
  };
  const gap = recordGap(recorded);
  if (gap !== undefined) return { ...row, kind: 'hold', failed: [], reason: gap, reads: 0, launches: 0 };

  const { repro, gate } = checked.item;
  const input = { ...approveFixture(entry, target), target, repro, gate, acceptanceSource };
  const context = { root, repo, env };
  const controls = await exerciseControls(input, context);
  const { result, runs, reads, launches } = await verify(input, context);
  return {
    ...row,
    kind: result.kind,
    failed: result.failed ?? [],
    reason: result.reason,
    reads,
    launches,
    runs: Object.fromEntries(Object.entries(runs).map(([role, run]) => [role, describeRun(run)])),
    controls,
  };
}

function removeCaseDirectory(root) {
  try {
    rmSync(root, { recursive: true, force: true });
    return true;
  } catch (error) {
    const code = error?.code ?? 'unknown error';
    // A closed terminal fails this write in a later event, which would replace the signal exit status.
    process.stderr.once('error', () => {});
    process.stderr.write(`Could not remove this case directory (${code}). Delete it yourself: ${root}\n`);
    return false;
  }
}

async function exercise(entry, cacheRoot) {
  let row;
  let removed = true;
  try {
    const root = mkdtempSync(join(cacheRoot, 'repro-example-'));
    try {
      row = await observeCase(entry, root);
    } finally {
      removed = removeCaseDirectory(root);
    }
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    row = { id: entry.id, label: entry.label, taskPassed: null, kind: 'hold', failed: [], reason };
  }
  return { row, removed };
}

function matchesReview(rows) {
  const reviewed = JSON.parse(readFileSync(new URL('./expected.json', import.meta.url), 'utf8'));
  const expected = reviewed.map(({ id, failed }) => ({ id, kind: failed.length === 0 ? 'pass' : 'fail', failed }));
  const observed = rows.map(({ id, kind, failed }) => ({ id, kind, failed }));
  return new Set(rows.map(({ id }) => id)).size === 9
    && isDeepStrictEqual(observed, expected)
    && rows.every(({ reads, launches, controls }) => reads === 2 && launches === 3
      && controls.length === 3 && controls.every(({ held }) => held));
}

async function deliverPendingSignals() {
  // Resuming inside a poll callback runs the first immediate before the next poll, so one turn can miss a signal.
  for (let turn = 0; turn < 2; turn += 1) await new Promise((resolve) => setImmediate(resolve));
}

async function main() {
  const cacheRoot = await prospectivePath(resolveCacheRoot());
  if (isInside(checkout, cacheRoot)) {
    process.stderr.write('The Vega cache must be outside this checkout.\n');
    return 2;
  }
  await ensureDir(cacheRoot);
  let interrupted;
  const recordInterrupt = (signal) => { interrupted ??= signal; };
  for (const signal of Object.keys(interruptStatus)) process.on(signal, recordInterrupt);
  const rows = [];
  for (const entry of cases) {
    const { row, removed } = await exercise(entry, cacheRoot);
    await deliverPendingSignals();
    if (interrupted !== undefined) return interruptStatus[interrupted];
    if (!removed) return 1;
    rows.push(row);
  }
  for (const signal of Object.keys(interruptStatus)) process.off(signal, recordInterrupt);
  const matched = matchesReview(rows);
  process.stdout.write(`${JSON.stringify({ matched, node: process.version, rows }, null, 2)}\n`);
  return matched ? 0 : 1;
}

if (process.argv.length > 2 || process.platform === 'win32') {
  process.stderr.write('Run this example without arguments on a POSIX system.\n');
  process.exitCode = 2;
} else {
  process.exitCode = await main();
}
