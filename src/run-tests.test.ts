import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { initCommittedGitRepo } from './cli-test-runner.test.fixture.js';
import { parseFrameworkReports } from './runners/framework-reports.js';
import { classifyTestExecution } from './runners/test-evidence.js';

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

function runRunner(cwd: string, cacheDir: string, args: readonly string[] = []) {
  const baseEnv = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => key !== 'NODE_TEST_CONTEXT' && !key.startsWith('SVEGA_SHARD_')),
  );
  return spawnSync(process.execPath, [runnerScript, ...args], {
    cwd,
    encoding: 'utf8',
    env: {
      ...baseEnv,
      SVEGA_CACHE_DIR: cacheDir,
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
    assert.match(result.stdout, /Test Run: 3 files/);
    assert.match(result.stdout, /Tests: 19 passed, 0 failed, 19 total/);
    assert.equal(parseFrameworkReports(result.stdout).malformed, false);
    assert.deepEqual(
      classifyTestExecution({ exitCode: result.status ?? -1, stdout: result.stdout, stderr: result.stderr }),
      { status: 'success', format: 'jest', total: 19, passed: 19, failed: 0, skipped: 0, cancelled: 0 },
    );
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
    assert.match(result.stdout, /Test Run: 2 files/);
    assert.match(result.stdout, /Tests: 1 passed, 1 failed, 2 total/);
    assert.equal(
      classifyTestExecution({ exitCode: result.status ?? -1, stdout: result.stdout, stderr: result.stderr }).status,
      'failure',
    );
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
    });

    const cleanResult = runRunner(workspace, isolatedCache, ['--changed', '--base=HEAD']);
    assert.equal(cleanResult.status, 0, cleanResult.stderr);
    assert.match(cleanResult.stdout, /No affected test files to run\./);

    await writeFile(join(workspace, 'src', 'math.ts'), 'export const add = (a: number, b: number) => a + b + 0;\n');
    const changedResult = runRunner(workspace, isolatedCache, ['--changed', '--base=HEAD', '--workers=2']);
    assert.equal(changedResult.status, 0, `${changedResult.stdout}\n${changedResult.stderr}`);
    assert.match(changedResult.stdout, /Test Run: 1 files/);
    assert.match(changedResult.stdout, /Tests: 1 passed, 0 failed, 1 total/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('enforces zero-effect budget on new test units and ratcheted ceilings on legacy units', async () => {
  await mkdir(outerCacheRoot, { recursive: true });
  const root = await mkdtemp(join(outerCacheRoot, 'run-tests-budget-'));
  const isolatedCache = join(root, 'cache');
  const workspace = join(root, 'workspace');
  try {
    const baseline = {
      schemaVersion: 1,
      newUnitDefaults: { maxCases: 64, maxSourceBytes: 131072, allowedEffects: [] },
      ratchetCeilings: { maxLegacyUnits: 1, maxTotalLegacyCases: 1, maxTotalLegacySourceBytes: 512 },
      legacyUnits: {
        'src/legacy.test.ts': { maxCases: 1, maxSourceBytes: 512, allowedEffects: ['spawn'] },
      },
    };
    await writeFiles(workspace, {
      'scripts/test-budget-baseline.json': JSON.stringify(baseline, null, 2),
      'src/phase5-mutants.test.ts': '// pure\n',
      'src/legacy.test.ts': '// legacy\n',
      'src/slow-new.test.ts': '// unbudgeted new spawn test\n',
      'dist/phase5-mutants.test.js': "import test from 'node:test';\ntest('pure', () => {});\n",
      'dist/legacy.test.js': [
        "import { spawnSync } from 'node:child_process';",
        "import test from 'node:test';",
        "test('allowed-legacy', () => { spawnSync(process.execPath, ['-e', '0']); });",
      ].join('\n'),
      'dist/slow-new.test.js': [
        "import { spawnSync } from 'node:child_process';",
        "import test from 'node:test';",
        "test('unbudgeted-spawn', () => { spawnSync(process.execPath, ['-e', '0']); });",
      ].join('\n'),
    });

    const spawnBlocked = runRunner(workspace, isolatedCache, ['--workers=2']);
    assert.notEqual(spawnBlocked.status, 0);
    assert.match(spawnBlocked.stderr, /src\/slow-new\.test\.ts:1 \[test-budget\/spawnAttempts\]/);

    await writeFile(
      join(workspace, 'dist', 'slow-new.test.js'),
      "import test from 'node:test';\ntest('unbudgeted-timer', async () => { await new Promise((r) => setTimeout(r, 5)); });\n",
    );
    const timerBlocked = runRunner(workspace, isolatedCache, ['--workers=2']);
    assert.notEqual(timerBlocked.status, 0);
    assert.match(timerBlocked.stderr, /src\/slow-new\.test\.ts:1 \[test-budget\/realTimerRequests\]/);

    await writeFile(
      join(workspace, 'dist', 'slow-new.test.js'),
      "import assert from 'node:assert/strict';\nimport test from 'node:test';\ntest('fast-pure', () => { assert.equal(2 + 2, 4); });\n",
    );
    const purePass = runRunner(workspace, isolatedCache, ['--workers=2']);
    assert.equal(purePass.status, 0, `${purePass.stdout}\n${purePass.stderr}`);

    await writeFile(
      join(workspace, 'dist', 'legacy.test.js'),
      "import test from 'node:test';\ntest('c1', () => {});\ntest('c2', () => {});\n",
    );
    const caseCapBlocked = runRunner(workspace, isolatedCache, ['--workers=2']);
    assert.notEqual(caseCapBlocked.status, 0);
    assert.match(caseCapBlocked.stderr, /src\/legacy\.test\.ts:1 \[test-budget\/cases\]/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
