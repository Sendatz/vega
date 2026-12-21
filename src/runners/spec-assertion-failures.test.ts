import assert from 'node:assert/strict';

import { createHash } from 'node:crypto';

import { spawnSync } from 'node:child_process';

import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';

import { join } from 'node:path';

import { test, type TestContext } from 'node:test';

import { ensureDir, resolveCacheRoot } from '../core/cache.js';

import { splitReportLines } from './report-lines.js';

import { hasSpecAssertionFailures } from './spec-assertion-failures.js';

function digest(root: string): string {
  return createHash('sha256').update(root, 'utf8').digest('hex');
}

async function fixture(context: TestContext): Promise<string> {
  const root = resolveCacheRoot();
  await ensureDir(root);
  const directory = await mkdtemp(join(root, 'spec-assertion-failures-'));
  context.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

test('accepts real Node spec assertions and rejects altered diagnostics', async (context) => {
  const directory = await fixture(context);
  await writeFile(join(directory, 'sample.mjs'), [
    "import assert from 'node:assert/strict';",
    "import { test } from 'node:test';",
    "test('same object', function 確認() { assert.equal({ x: 1 }, { x: 1 }); });",
    "test('not deep equal', () => assert.notDeepEqual({ x: 1 }, { x: 1 }));",
    "test('scalar', () => assert.equal(1, 2));",
    "test('async', async function verify() { await Promise.resolve(); assert.equal({ x: 1 }, { x: 1 }); });",
    '',
  ].join('\n'));
  const env: NodeJS.ProcessEnv = { ...process.env, FORCE_COLOR: '0' };
  for (const key of ['NODE_OPTIONS', 'NODE_TEST_CONTEXT', 'NO_COLOR', 'NODE_DISABLE_COLORS']) delete env[key];
  const result = spawnSync(process.execPath, ['--test', '--test-reporter=spec', 'sample.mjs'], {
    cwd: directory,
    encoding: 'utf8',
    env,
  });
  assert.equal(result.error, undefined);
  assert.equal(result.status, 1, result.stderr);
  const { lines } = splitReportLines(result.stdout);
  const start = lines.indexOf('✖ failing tests:');
  const rows = ['same object', 'not deep equal', 'scalar', 'async'].map((title) =>
    lines.find((line) => line.startsWith(`✖ ${title} (`)) ?? '',
  );
  assert.ok(rows.every((row) => row !== ''));
  const workspace = await realpath(directory);
  assert.equal(hasSpecAssertionFailures(lines, start, rows, digest(workspace)), true);
  assert.equal(hasSpecAssertionFailures([...lines.slice(0, -2), 'trailing', ''], start, rows, digest(workspace)), false);
});

test('accepts real notDeepEqual diagnostics whose compared objects contain ERR_ASSERTION', async (context) => {
  const directory = await fixture(context);
  const nestedDirectory = join(directory, 'dir with spaces');
  await mkdir(nestedDirectory);
  await writeFile(join(nestedDirectory, 'nested.mjs'), [
    "import assert from 'node:assert/strict';",
    "import { test } from 'node:test';",
    "test('matching error fields', () => { const e = { code: 'ERR_ASSERTION', message: 'no' }; assert.notDeepEqual(e, { ...e }); });",
    '',
  ].join('\n'));
  const env: NodeJS.ProcessEnv = { ...process.env, FORCE_COLOR: '0' };
  for (const key of ['NODE_OPTIONS', 'NODE_TEST_CONTEXT', 'NO_COLOR', 'NODE_DISABLE_COLORS']) delete env[key];
  const result = spawnSync(process.execPath, ['--test', '--test-reporter=spec', join('dir with spaces', 'nested.mjs')], {
    cwd: directory,
    encoding: 'utf8',
    env,
  });
  assert.equal(result.error, undefined);
  assert.equal(result.status, 1, result.stderr);
  const { lines } = splitReportLines(result.stdout);
  const start = lines.indexOf('✖ failing tests:');
  const row = lines.find((line) => line.startsWith('✖ matching error fields (')) ?? '';
  assert.notEqual(row, '');
  const workspace = await realpath(directory);
  assert.equal(hasSpecAssertionFailures(lines, start, [row], digest(workspace)), true);
});
