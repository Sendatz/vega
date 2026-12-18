import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { initCommittedGitRepo } from './cli-test-runner.test.fixture.js';
import { parseFrameworkReports } from './runners/framework-reports.js';

const sourceRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const runnerScript = join(sourceRoot, 'scripts', 'run-tests.mjs');
const outerCacheRoot = process.env.SVEGA_CACHE_DIR ?? join(homedir(), '.cache', 'svega');

async function writeFiles(root: string, files: Readonly<Record<string, string>>): Promise<void> {
  await Promise.all(Object.entries(files).map(async ([rel, content]) => {
    const abs = join(root, rel);
    await mkdir(dirname(abs), { recursive: true });
    await writeFile(abs, content);
  }));
}

function runRunner(
  cwd: string,
  cacheDir: string,
  args: readonly string[] = [],
  extraEnv: Readonly<Record<string, string>> = {},
) {
  const baseEnv = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => key !== 'NODE_TEST_CONTEXT' && !key.startsWith('SVEGA_SHARD_')),
  );
  return spawnSync(process.execPath, [runnerScript, ...args], {
    cwd,
    encoding: 'utf8',
    env: {
      ...baseEnv,
      SVEGA_CACHE_DIR: cacheDir,
      ...extraEnv,
    },
  });
}

test('discovers and executes all tests across workers including sub-file shards', async () => {
  await mkdir(outerCacheRoot, { recursive: true });
  const root = await mkdtemp(join(outerCacheRoot, 'run-tests-suite-'));
  const isolatedCache = join(root, 'cache');
  const workspace = join(root, 'workspace');
  try {
    const heavyTests = Array.from({ length: 10 }, (_, idx) =>
      `test('heavy-${idx}', () => { assert.equal(${idx} + 1, ${idx + 1}); });`,
    ).join('\n');
    await writeFiles(workspace, {
      'dist/phase5-mutants.test.js': [
        "import assert from 'node:assert/strict';",
        "import test from 'node:test';",
        ...Array.from({ length: 7 }, (_, i) => `test('p5-${i}', () => { assert.ok(true); });`),
      ].join('\n'),
      'dist/cli.test.js': [
        "import assert from 'node:assert/strict';",
        "import test from 'node:test';",
        heavyTests,
      ].join('\n'),
      'dist/nested/unit.test.js': [
        "import assert from 'node:assert/strict';",
        "import test from 'node:test';",
        "test('nested-a', () => { assert.equal(2 * 3, 6); });",
        "test('nested-b', () => { assert.equal('ok'.length, 2); });",
      ].join('\n'),
    });
    const result = runRunner(workspace, isolatedCache, ['--workers=8']);
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
    assert.match(result.stdout, /^Test Run: 3 files \(\d+ workers, \d+ shards\) in [\d.]+s$/m);
    assert.match(result.stdout, /^Tests: 19 passed, 0 failed, 19 total$/m);
    const parsed = parseFrameworkReports(result.stdout);
    assert.equal(parsed.malformed, false);
    assert.equal(parsed.reports.length, 1);
    assert.equal(parsed.reports[0]?.positiveProof, true);
    assert.equal(parsed.reports[0]?.counts.total, 19);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('reports failing test file and name on stderr and exits non-zero', async () => {
  await mkdir(outerCacheRoot, { recursive: true });
  const root = await mkdtemp(join(outerCacheRoot, 'run-tests-fail-'));
  const isolatedCache = join(root, 'cache');
  const workspace = join(root, 'workspace');
  try {
    await writeFiles(workspace, {
      'dist/phase5-mutants.test.js': "import test from 'node:test';\ntest('ok', () => {});\n",
      'dist/broken.test.js': [
        "import assert from 'node:assert/strict';",
        "import test from 'node:test';",
        "test('deliberate-boom', () => { assert.equal(1, 2); });",
      ].join('\n'),
    });
    const result = runRunner(workspace, isolatedCache, ['--workers=2']);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /FAIL dist\/broken\.test\.js:\d+ — deliberate-boom/);
    assert.match(result.stdout, /Test Run: 2 files .*\n.*Tests: 1 passed, 1 failed, 2 total/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('selects only reverse-dependent test files in --changed mode', async () => {
  await mkdir(outerCacheRoot, { recursive: true });
  const root = await mkdtemp(join(outerCacheRoot, 'run-tests-changed-'));
  const isolatedCache = join(root, 'cache');
  const workspace = join(root, 'workspace');
  try {
    initCommittedGitRepo(workspace, {
      'src/math.ts': 'export const add = (a: number, b: number) => a + b;\n',
      'src/text.ts': 'export const upper = (s: string) => s.toUpperCase();\n',
      'src/math.test.ts': '// math test\n',
      'src/text.test.ts': '// text test\n',
      'dist/math.js': 'export const add = (a, b) => a + b;\n',
      'dist/text.js': 'export const upper = (s) => s.toUpperCase();\n',
      'dist/math.test.js': "import test from 'node:test';\nimport { add } from './math.js';\ntest('add', () => { if (add(1, 2) !== 3) throw new Error('bad'); });\n",
      'dist/text.test.js': "import test from 'node:test';\nimport { upper } from './text.js';\ntest('upper', () => { if (upper('a') !== 'A') throw new Error('bad'); });\n",
      'dist/phase5-mutants.test.js': "import test from 'node:test';\ntest('p5', () => {});\n",
    }, 'init');

    const cleanResult = runRunner(workspace, isolatedCache, ['--changed', '--base=HEAD']);
    assert.equal(cleanResult.status, 0, cleanResult.stderr);
    assert.match(cleanResult.stdout, /No affected test files to run\./);

    await writeFile(join(workspace, 'src', 'math.ts'), 'export const add = (a: number, b: number) => a + b + 0;\n');
    const changedResult = runRunner(workspace, isolatedCache, ['--changed', '--base=HEAD', '--workers=2']);
    assert.equal(changedResult.status, 0, `${changedResult.stdout}\n${changedResult.stderr}`);
    assert.match(changedResult.stdout, /Test Run: 1 files .*\n.*Tests: 1 passed, 0 failed, 1 total/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('fails with BUDGET EXCEEDED when a new test file overruns SVEGA_NEW_TEST_BUDGET_MS', async () => {
  await mkdir(outerCacheRoot, { recursive: true });
  const root = await mkdtemp(join(outerCacheRoot, 'run-tests-budget-'));
  const isolatedCache = join(root, 'cache');
  const workspace = join(root, 'workspace');
  try {
    await writeFiles(workspace, {
      'dist/phase5-mutants.test.js': "import test from 'node:test';\ntest('ok', () => {});\n",
      'dist/slow-new.test.js': [
        "import test from 'node:test';",
        "test('sleeps', async () => { await new Promise((resolve) => setTimeout(resolve, 40)); });",
      ].join('\n'),
    });
    const result = runRunner(workspace, isolatedCache, ['--workers=2'], { SVEGA_NEW_TEST_BUDGET_MS: '10' });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /BUDGET EXCEEDED dist\/slow-new\.test\.js: \d+ms > 10ms/);
    const disabled = runRunner(workspace, isolatedCache, ['--workers=2'], {
      SVEGA_NEW_TEST_BUDGET_MS: '10',
      SVEGA_DISABLE_TEST_BUDGET: '1',
    });
    assert.equal(disabled.status, 0, `${disabled.stdout}\n${disabled.stderr}`);
    const ci = runRunner(workspace, isolatedCache, ['--workers=2'], { CI: '1', SVEGA_NEW_TEST_BUDGET_MS: '10' });
    assert.notEqual(ci.status, 0);
    assert.match(ci.stderr, /BUDGET EXCEEDED dist\/slow-new\.test\.js: \d+ms > 10ms/);
    const ciDisabled = runRunner(workspace, isolatedCache, ['--workers=2'], {
      CI: '1',
      SVEGA_NEW_TEST_BUDGET_MS: '10',
      SVEGA_DISABLE_TEST_BUDGET: '1',
    });
    assert.equal(ciDisabled.status, 0, `${ciDisabled.stdout}\n${ciDisabled.stderr}`);
    const runnerSource = await readFile(runnerScript, 'utf8');
    assert.doesNotMatch(runnerSource, /darwin/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
