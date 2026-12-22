import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));
let cachedTs;
function loadTs() {
  cachedTs ??= createRequire(import.meta.url)('typescript');
  return cachedTs;
}

const testCases = [
  {
    pr: 63,
    fixPr: 75,
    name: 'post-merge-watch',
    oldRevision: '700b60219bf24a860d40d3a3fe0b9e2bcbe60a36',
    fixedRevision: '20d5c2b87e2944a8a5427e334488924e6dc320bf',
  },
  {
    pr: 50,
    fixPr: 76,
    name: 'task-wave-planner',
    oldRevision: '0ac8fdb7fb2b0d59fd5d3269aa6d22974eb02981',
    fixedRevision: '26d27e4c1b84f11bbffc4e6471998987820c2836',
  },
  {
    pr: 53,
    fixPr: 78,
    name: 'routing-economics',
    oldRevision: '7710491b5d2252ee5528acaa222ea32ead9cfe09',
    fixedRevision: 'a35d425d4a026beadaec1a26db84ebb59373fe8d',
  },
];

function git(args) {
  return execFileSync('git', args, {
    cwd: repoRoot,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, GIT_NO_LAZY_FETCH: '1', GIT_NO_REPLACE_OBJECTS: '1' },
  });
}

function hasObject(object) {
  try {
    git(['cat-file', '-e', object]);
    return true;
  } catch {
    return false;
  }
}

function realTarget(path) {
  try {
    return realpathSync(path);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return join(realTarget(dirname(path)), relative(dirname(path), path));
  }
}

function repositoryRoots() {
  const worktrees = git(['worktree', 'list', '--porcelain', '-z'])
    .split('\0')
    .filter((field) => field.startsWith('worktree '))
    .map((field) => field.slice('worktree '.length));
  const commonDir = git(['rev-parse', '--path-format=absolute', '--git-common-dir']).replace(/\n$/, '');
  return [repoRoot, commonDir, ...worktrees];
}

function fileIdentity(path) {
  const stats = statSync(path, { bigint: true, throwIfNoEntry: false });
  return stats && `${stats.dev}:${stats.ino}`;
}

function isInsideRepo(path) {
  const roots = new Set(repositoryRoots().map(fileIdentity).filter(Boolean));
  for (let current = path; ; current = dirname(current)) {
    if (roots.has(fileIdentity(current))) return true;
    if (current === dirname(current)) return false;
  }
}

function createScratch() {
  const cacheDir = process.env.SVEGA_CACHE_DIR
    || join(process.env.XDG_CACHE_HOME || join(homedir(), '.cache'), 'svega');
  const target = realTarget(resolve(cacheDir, 'replay'));
  if (isInsideRepo(target)) {
    throw new Error('The cache directory must be outside the repository.');
  }
  mkdirSync(target, { recursive: true });
  return mkdtempSync(join(target, 'run-'));
}

function runSpec(scratch, name, implementation, spec) {
  const cwd = mkdtempSync(join(scratch, `${name}-`));
  writeFileSync(join(cwd, 'package.json'), JSON.stringify({ type: 'module' }));
  const ts = loadTs();
  for (const [object, stem] of [[implementation, name], [spec, `${name}.test`]]) {
    const output = ts.transpileModule(git(['cat-file', 'blob', object]), {
      compilerOptions: { target: ts.ScriptTarget.ES2023, module: ts.ModuleKind.ESNext },
    });
    writeFileSync(join(cwd, `${stem}.js`), output.outputText);
  }
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const run = spawnSync(process.execPath, ['--test', '--test-reporter=tap', `${name}.test.js`], {
    cwd,
    env,
    encoding: 'utf8',
    timeout: 60_000,
  });
  const count = (label) => {
    const match = run.stdout.match(new RegExp(`^# ${label} (\\d+)$`, 'm'));
    if (!match) throw new Error(`The ${name} test run reported no ${label} count.`);
    return Number(match[1]);
  };
  const failed = [...run.stdout.matchAll(/^not ok \d+ - (.*)$/gm)].map((match) => match[1]);
  return {
    exitCode: run.status,
    tests: count('tests'),
    pass: count('pass'),
    fail: count('fail'),
    assertionFailures: run.stdout.match(/^ +code: 'ERR_ASSERTION'$/gm)?.length ?? 0,
    failed,
  };
}

function replay(scratch, { pr, fixPr, name, oldRevision, fixedRevision }) {
  const identity = { pr, fixPr, name, oldRevision, fixedRevision };
  const oldImplementation = `${oldRevision}:src/core/${name}.ts`;
  const fixedImplementation = `${fixedRevision}:src/core/${name}.ts`;
  const fixedSpec = `${fixedRevision}:src/core/${name}.test.ts`;
  const missing = [oldImplementation, fixedImplementation, fixedSpec].filter((object) => !hasObject(object));
  if (missing.length > 0) return { ...identity, status: 'missing', missing };

  const before = runSpec(scratch, name, oldImplementation, fixedSpec);
  const after = runSpec(scratch, name, fixedImplementation, fixedSpec);
  const failsOnBehavior = before.exitCode === 1
    && before.tests === after.tests
    && before.fail > 0
    && before.assertionFailures === before.fail;
  const passes = after.exitCode === 0 && after.tests > 0 && after.pass === after.tests;
  return { ...identity, status: failsOnBehavior && passes ? 'reproduced' : 'not-reproduced', before, after };
}

function main() {
  if (process.argv.length > 2) throw new Error('vega-replay takes no arguments.');
  git(['rev-parse', '--git-dir']);
  const scratch = createScratch();
  try {
    const cases = testCases.map((testCase) => replay(scratch, testCase));
    if (cases.some((item) => item.status === 'missing')) return { status: 'missing', exitCode: 2, cases };
    const reproduced = cases.every((item) => item.status === 'reproduced');
    return { status: reproduced ? 'ok' : 'failed', exitCode: reproduced ? 0 : 1, cases };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

let report;
try {
  report = main();
} catch (error) {
  report = { status: 'error', exitCode: 1, error: error.message };
}
const { exitCode, ...body } = report;
process.stdout.write(`${JSON.stringify({ schemaVersion: 1, ...body }, null, 2)}\n`);
process.exitCode = exitCode;
