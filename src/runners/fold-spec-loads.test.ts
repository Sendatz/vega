import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { ensureDir, resolveCacheRoot } from '../core/cache.js';
import { summary } from './fold-spec-loads.test.fixture.js';
import { classifyTestExecution } from './test-evidence.js';
import { execMemoNodeTest } from './test-evidence.test.fixture.js';

function spawnMemoNodeTest(args: readonly string[], options: { readonly cwd: string; readonly env: NodeJS.ProcessEnv }) {
  return execMemoNodeTest(
    args.filter((arg) => arg.startsWith('--')),
    args.filter((arg) => !arg.startsWith('--')),
    options.cwd,
    options.env,
  );
}

test('does not let separate multiline loads explain each other', async (context) => {
  const cacheRoot = resolveCacheRoot();
  await ensureDir(cacheRoot);
  const root = await mkdtemp(join(cacheRoot, 'fold-spec-loads-'));
  context.after(() => rm(root, { recursive: true, force: true }));
  const first = ['a (1ms)', '✔ b (1ms)', ...summary(2), '✔ c'].join('\n');
  const second = ['d (1ms)', ...summary(2), '✔ e (1ms)', '✔ f'].join('\n');
  await writeFile(join(root, first), '');
  await writeFile(join(root, second), '');

  await Promise.all(['0', '1'].map(async (color) => {
    const env: NodeJS.ProcessEnv = { ...process.env, FORCE_COLOR: color, HOME: root };
    for (const key of ['NODE_TEST_CONTEXT', 'NODE_OPTIONS', 'NO_COLOR', 'NODE_DISABLE_COLORS']) delete env[key];
    const { status, stdout, stderr } = await spawnMemoNodeTest(
      ['--test', '--test-concurrency=1', '--test-reporter=spec', first, second],
      { cwd: root, env },
    );
    assert.equal(status, 0, stdout + stderr);
    for (const output of [stdout, stdout.replace(/(?:\x1b\[34m)?ℹ duration_ms [^\n]*(?:\x1b\[39m)?\n$/, '')]) {
      const result = classifyTestExecution({ exitCode: status, stdout: output, stderr, workspace: { root, cwd: root } });
      assert.deepEqual([result.status, result.passed], ['unknown', 2], output);
    }
  }));
});

test('keeps 33 genuine tests in repeated reports proven with ordinary diagnostics', async (context) => {
  const cacheRoot = resolveCacheRoot();
  await ensureDir(cacheRoot);
  const root = await mkdtemp(join(cacheRoot, 'fold-spec-loads-'));
  context.after(() => rm(root, { recursive: true, force: true }));
  const files = Array.from({ length: 33 }, (_, index) => `case-${index}.cjs`);
  for (const [index, file] of files.entries()) {
    await writeFile(join(root, file), `require('node:test')('case ${index}', () => require('node:assert/strict').equal(2 + 2, 4));`);
  }
  const run = () => {
    const env: NodeJS.ProcessEnv = { ...process.env, HOME: root, NO_COLOR: '1' };
    for (const key of ['NODE_TEST_CONTEXT', 'NODE_OPTIONS', 'FORCE_COLOR', 'NODE_DISABLE_COLORS']) delete env[key];
    return spawnMemoNodeTest(['--test', '--test-concurrency=1', '--test-reporter=spec', ...files], {
      cwd: root, env,
    });
  };
  const [first, second] = await Promise.all([run(), run()]);
  assert.equal(first.status, 0, first.stdout + first.stderr);
  assert.equal(second.status, 0, second.stdout + second.stderr);
  const stdout = `ordinary diagnostic /test\n${first.stdout}\n${second.stdout}`;
  const result = classifyTestExecution({ exitCode: 0, stdout, stderr: '', workspace: { root, cwd: root } });
  assert.deepEqual([result.status, result.passed], ['success', 33]);
});

test('does not combine incoming labels across the preceding summary into test proof', async (context) => {
  const cacheRoot = resolveCacheRoot();
  await ensureDir(cacheRoot);
  const root = await mkdtemp(join(cacheRoot, 'fold-spec-loads-'));
  context.after(() => rm(root, { recursive: true, force: true }));
  const totals = summary(2);
  const incoming = ['q.cjs (2ms)', '✔ pre0 (3ms)', '✔ pre1 (3ms)', ...totals, '✔ post0 (4ms)', 'end'].join('\n');
  const outgoing = ['s (2ms)', ...totals, '✔ post0 (4ms)', '✔ tail'].join('\n');
  await writeFile(join(root, incoming), '');
  await writeFile(join(root, outgoing), '');

  await Promise.all([[incoming, outgoing], [outgoing, incoming]].map(async (names) => {
    const env: NodeJS.ProcessEnv = { ...process.env, HOME: root, NO_COLOR: '1' };
    for (const key of ['NODE_TEST_CONTEXT', 'NODE_OPTIONS', 'FORCE_COLOR', 'NODE_DISABLE_COLORS']) delete env[key];
    const { status, stdout, stderr } = await spawnMemoNodeTest(
      ['--test', '--test-concurrency=1', '--test-reporter=spec', ...names],
      { cwd: root, env },
    );
    assert.equal(status, 0, stdout + stderr);
    for (const output of [stdout, stdout.replace(/(?:\x1b\[34m)?ℹ duration_ms [^\n]*(?:\x1b\[39m)?\n$/, '')]) {
      const result = classifyTestExecution({ exitCode: status, stdout: output, stderr, workspace: { root, cwd: root } });
      assert.deepEqual([result.status, result.passed], ['unknown', 2], output);
    }
  }));
});

test('keeps repeated one-test reports proven from an ordinary source directory', async (context) => {
  const cacheRoot = resolveCacheRoot();
  await ensureDir(cacheRoot);
  const root = await mkdtemp(join(cacheRoot, 'fold-spec-loads-'));
  context.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'single.cjs'), "require('node:test')('single', () => require('node:assert/strict').equal(2 + 2, 4));");
  const outputs: string[] = [];
  for (let attempt = 0; attempt < 33; attempt += 1) {
    const env: NodeJS.ProcessEnv = { ...process.env, HOME: root, NO_COLOR: '1' };
    for (const key of ['NODE_TEST_CONTEXT', 'NODE_OPTIONS', 'FORCE_COLOR', 'NODE_DISABLE_COLORS']) delete env[key];
    const { status, stdout, stderr } = await spawnMemoNodeTest(
      ['--test', '--test-concurrency=1', '--test-reporter=spec', 'single.cjs'],
      { cwd: root, env },
    );
    assert.equal(status, 0, stdout + stderr);
    outputs.push(stdout, 'ordinary diagnostic\n');
  }
  const result = classifyTestExecution({ exitCode: 0, stdout: outputs.join(''), stderr: '', workspace: { root, cwd: root } });
  assert.deepEqual([result.status, result.passed], ['success', 1]);
});

test('keeps concatenated genuine runs proven when exit logs consume the crossing budget', async (context) => {
  const cacheRoot = resolveCacheRoot();
  await ensureDir(cacheRoot);
  const root = await mkdtemp(join(cacheRoot, 'fold-spec-loads-'));
  context.after(() => rm(root, { recursive: true, force: true }));
  const printer = (title: string) => `process.on('exit',()=>console.log('bye'));require('node:test')(${JSON.stringify(title)},()=>{console.log(${JSON.stringify(Array.from({ length: 4 }, (_, index) => `✔ step ${index} (1ms)`).join('\n'))});require('node:assert/strict').equal(2+2,4)});`;
  await writeFile(join(root, 'a.cjs'), printer('first'));
  await writeFile(join(root, 'b.cjs'), printer('second'));
  const run = (file: string) => {
    const env: NodeJS.ProcessEnv = { ...process.env, HOME: root, NO_COLOR: '1' };
    for (const key of ['NODE_TEST_CONTEXT', 'NODE_OPTIONS', 'FORCE_COLOR', 'NODE_DISABLE_COLORS']) delete env[key];
    return spawnMemoNodeTest(
      ['--test', '--test-concurrency=1', '--test-reporter=spec', file], { cwd: root, env });
  };
  const [first, second] = await Promise.all([run('a.cjs'), run('b.cjs')]);
  assert.equal(first.status, 0, first.stdout + first.stderr);
  assert.equal(second.status, 0, second.stdout + second.stderr);
  const result = classifyTestExecution({ exitCode: 0, stdout: first.stdout + second.stdout, stderr: '', workspace: { root, cwd: root } });
  assert.equal(result.status, 'success');
});

test('does not clear nested multiline file evidence when many proof spans are present', async (context) => {
  const cacheRoot = resolveCacheRoot();
  await ensureDir(cacheRoot);
  const root = await mkdtemp(join(cacheRoot, 'fold-spec-loads-'));
  context.after(() => rm(root, { recursive: true, force: true }));
  const nested = [
    'nested (1ms)',
    ...Array.from({ length: 6 }, () => '✔ a'),
    ...summary(1),
    ...Array.from({ length: 6 }, () => 'a (1ms)'),
    'tail',
  ].join('\n');
  await writeFile(join(root, nested), '');
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: root, NO_COLOR: '1' };
  for (const key of ['NODE_TEST_CONTEXT', 'NODE_OPTIONS', 'FORCE_COLOR', 'NODE_DISABLE_COLORS']) delete env[key];
  const { status, stdout, stderr } = await spawnMemoNodeTest(
    ['--test', '--test-concurrency=1', '--test-reporter=spec', nested],
    { cwd: root, env },
  );
  assert.equal(status, 0, stdout + stderr);
  const result = classifyTestExecution({ exitCode: status, stdout, stderr, workspace: { root, cwd: root } });
  assert.deepEqual([result.status, result.passed], ['unknown', 1], stdout);
});

test('a script suffix inside a real Node spec file name does not hide a genuine test', async (context) => {
  const cacheRoot = resolveCacheRoot();
  await ensureDir(cacheRoot);
  const root = await mkdtemp(join(cacheRoot, 'fold-spec-loads-'));
  context.after(() => rm(root, { recursive: true, force: true }));
  const shorter = 'a (3ms)\nend';
  const longer = `${shorter} (9ms)\n✔ c.cjs`;
  await writeFile(join(root, shorter), '');
  await writeFile(join(root, longer), '');
  await writeFile(join(root, 'genuine.cjs'), "require('node:test')('genuine', () => require('node:assert/strict').equal(2 + 2, 4));");
  await Promise.all(['0', '1'].map(async (color) => {
    const env: NodeJS.ProcessEnv = { ...process.env, FORCE_COLOR: color };
    for (const key of ['NODE_TEST_CONTEXT', 'NODE_OPTIONS', 'NO_COLOR', 'NODE_DISABLE_COLORS']) delete env[key];
    const { status, stdout, stderr } = await spawnMemoNodeTest(
      ['--test', '--test-concurrency=1', '--test-reporter=spec', longer, 'genuine.cjs'],
      { cwd: root, env },
    );
    assert.equal(status, 0, stdout + stderr);
    const result = classifyTestExecution({ exitCode: status, stdout, stderr, workspace: { root, cwd: root } });
    assert.deepEqual([result.status, result.passed], ['success', 2], stdout);
  }));
});

test('short repeated summaries in a file name do not prove tests and do not hide independent tests', async (context) => {
  const cacheRoot = resolveCacheRoot();
  await ensureDir(cacheRoot);
  const root = await mkdtemp(join(cacheRoot, 'fold-spec-loads-'));
  context.after(() => rm(root, { recursive: true, force: true }));
  const summaries = summary(1);
  const empty = ['x (1ms)', ...summaries, '✔ middle (2ms)', ...summaries, 'last'].join('\n');
  const repeated = empty.replace(/last$/, '✔ last');
  const real = "require('node:test')('genuine', () => require('node:assert/strict').equal(2 + 2, 4));";
  for (const filename of [empty, repeated]) await writeFile(join(root, filename), '');
  for (const filename of ['aaa.cjs', 'zzz.cjs']) await writeFile(join(root, filename), real);
  const classify = async (...files: readonly string[]) => {
    const env: NodeJS.ProcessEnv = { ...process.env, HOME: root, NO_COLOR: '1' };
    for (const key of ['NODE_TEST_CONTEXT', 'NODE_OPTIONS', 'FORCE_COLOR', 'NODE_DISABLE_COLORS']) delete env[key];
    const { status, stdout, stderr } = await spawnMemoNodeTest(
      ['--test', '--test-concurrency=1', '--test-reporter=spec', ...files],
      { cwd: root, env },
    );
    assert.equal(status, 0, stdout + stderr);
    return classifyTestExecution({ exitCode: status, stdout, stderr, workspace: { root, cwd: root } });
  };
  const [c1, c2, c3, c4, c5] = await Promise.all([
    classify(empty), classify(empty, 'zzz.cjs'), classify('aaa.cjs', empty), classify(repeated, 'zzz.cjs'), classify('aaa.cjs', repeated),
  ]);
  assert.deepEqual([c1.status, c2.status, c3.status, c4.status, c5.status], ['unknown', 'success', 'success', 'success', 'success']);
});

test('a full summary inside an unused short file name does not prove the selected multiline file ran tests', async (context) => {
  const cacheRoot = resolveCacheRoot();
  await ensureDir(cacheRoot);
  const root = await mkdtemp(join(cacheRoot, 'fold-spec-loads-'));
  context.after(() => rm(root, { recursive: true, force: true }));
  const onePassingSummary = summary(1);
  const short = ['middle (2ms)', ...onePassingSummary, 'last'].join('\n');
  const full = ['x (1ms)', ...onePassingSummary, `✔ ${short}`].join('\n');
  await writeFile(join(root, short), '');
  await writeFile(join(root, full), '');

  await Promise.all(['0', '1'].map(async (color) => {
    const env: NodeJS.ProcessEnv = { ...process.env, FORCE_COLOR: color, HOME: root };
    for (const key of ['NODE_TEST_CONTEXT', 'NODE_OPTIONS', 'NO_COLOR', 'NODE_DISABLE_COLORS']) delete env[key];
    const { status, stdout, stderr } = await spawnMemoNodeTest(
      ['--test', '--test-concurrency=1', '--test-reporter=spec', full],
      { cwd: root, env },
    );
    assert.equal(status, 0, stdout + stderr);
    const result = classifyTestExecution({ exitCode: status, stdout, stderr, workspace: { root, cwd: root } });
    assert.deepEqual([result.status, result.passed], ['unknown', 1], stdout);
    const truncated = stdout.replace(/(?:\x1b\[34m)?ℹ duration_ms [^\n]*(?:\x1b\[39m)?\n$/, '');
    assert.notEqual(truncated, stdout);
    const partial = classifyTestExecution({ exitCode: status, stdout: truncated, stderr, workspace: { root, cwd: root } });
    assert.deepEqual([partial.status, partial.passed], ['unknown', 1], truncated);
  }));
});
