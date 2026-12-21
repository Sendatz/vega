import assert from 'node:assert/strict';

import { createHash } from 'node:crypto';

import { spawnSync } from 'node:child_process';

import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';

import { join } from 'node:path';

import { test, type TestContext } from 'node:test';

import { ensureDir, resolveCacheRoot } from '../core/cache.js';

import { workspaceFiles } from './report-files.js';

import { classifyTestExecution } from './test-evidence.js';

import { nodeReproSpecTargets } from './repro-spec-targets.js';

import { evidence, targets } from './repro-spec-targets.test.fixture.js';

async function digestWorkspace(root: string): Promise<string> {
  return createHash('sha256').update(await realpath(root), 'utf8').digest('hex');
}

async function fixture(context: TestContext, files: Readonly<Record<string, string>>): Promise<string> {
  const root = resolveCacheRoot();
  await ensureDir(root);
  const directory = await mkdtemp(join(root, 'repro-spec-targets-'));
  context.after(() => rm(directory, { recursive: true, force: true }));
  for (const [name, source] of Object.entries(files)) await writeFile(join(directory, name), source, { flag: 'wx' });
  return directory;
}

function run(directory: string, file: string): { readonly output: string; readonly exitCode: number } {
  const env: NodeJS.ProcessEnv = { ...process.env, FORCE_COLOR: '0' };
  for (const key of ['NODE_OPTIONS', 'NODE_TEST_CONTEXT', 'NO_COLOR', 'NODE_DISABLE_COLORS']) delete env[key];
  const result = spawnSync(process.execPath, ['--test', '--test-reporter=spec', file], {
    cwd: directory,
    env,
    encoding: 'utf8',
  });
  assert.equal(result.error, undefined);
  return { output: result.stdout, exitCode: result.status ?? 1 };
}

test('reports the original asserted failure from real Node spec output', async (context) => {
  const directory = await fixture(context, {
    'sample.mjs': `import assert from 'node:assert/strict';\nimport { test } from 'node:test';\ntest('answer is 42', () => assert.equal(41, 42));\ntest.skip('not executed');\ntest('first #a \\\\ name', () => {});\ntest('extra success', () => {});\ntest('second failure', () => assert.equal(1, 2));\n`,
  });
  const { output, exitCode } = run(directory, 'sample.mjs');
  const execution = classifyTestExecution({ exitCode, stdout: output, stderr: '', workspace: { cwd: directory, root: directory } });
  assert.equal(execution.status, 'failure');
  assert.equal(execution.format, 'node-spec', JSON.stringify(execution));
  assert.deepEqual(targets(output, execution, workspaceFiles({ cwd: directory, root: directory }), await digestWorkspace(directory)), ['answer is 42', 'second failure']);
});

test('returns only passing test labels from real green output', async (context) => {
  const directory = await fixture(context, {
    'pass.mjs': `import { test } from 'node:test';\ntest.skip('skipped target');\ntest.todo('todo target');\ntest('answer is 42', () => {});\ntest('unrelated', () => {});\n`,
  });
  const { output, exitCode } = run(directory, 'pass.mjs');
  const execution = classifyTestExecution({ exitCode, stdout: output, stderr: '', workspace: { cwd: directory, root: directory } });
  assert.equal(execution.status, 'success');
  assert.deepEqual(targets(output, execution, workspaceFiles({ cwd: directory, root: directory }), await digestWorkspace(directory)), ['answer is 42', 'unrelated']);
});

test('rejects actual module-load and syntax failures from Node spec output', async (context) => {
  const directory = await fixture(context, {
    'missing.mjs': "import './not-present.mjs';\n",
    'syntax.mjs': 'export const broken = ;\n',
  });
  for (const file of ['missing.mjs', 'syntax.mjs']) {
    const { output, exitCode } = run(directory, file);
    const execution = classifyTestExecution({ exitCode, stdout: output, stderr: '', workspace: { cwd: directory, root: directory } });
    assert.equal(execution.status, 'failure');
    assert.equal(targets(output, execution, workspaceFiles({ cwd: directory, root: directory }), await digestWorkspace(directory)), undefined);
  }
});

test('accepts a real Node assertion from a named test callback', async (context) => {
  const directory = await fixture(context, {
    'named.mjs': `import assert from 'node:assert/strict';\nimport { test } from 'node:test';\ntest('answer', function checkAnswer() { assert.equal(1, 2); });\n`,
  });
  const { output, exitCode } = run(directory, 'named.mjs');
  const workspace = { cwd: directory, root: directory };
  const execution = classifyTestExecution({ exitCode, stdout: output, stderr: '', workspace });
  assert.equal(execution.status, 'failure');
  assert.match(output, /at TestContext\.checkAnswer \(/);
  assert.deepEqual(targets(output, execution, workspaceFiles(workspace), await digestWorkspace(directory)), ['answer']);
});

test('accepts real assertions from async, anonymous async, and Unicode named callbacks', async (context) => {
  const cases = [
    { file: 'async.mjs', title: 'reject', callback: 'async function verify()' },
    { file: 'anonymous.mjs', title: 'anonymous', callback: 'async function ()' },
    { file: 'unicode.mjs', title: 'unicode', callback: 'async function 確認()' },
  ];
  for (const scenario of cases) {
    const directory = await fixture(context, {
      [scenario.file]: `import assert from 'node:assert/strict';\nimport { test } from 'node:test';\ntest(${JSON.stringify(scenario.title)}, ${scenario.callback} { await assert.rejects(Promise.resolve(2)); });\n`,
    });
    const { output, exitCode } = run(directory, scenario.file);
    const workspace = { cwd: directory, root: directory };
    const execution = classifyTestExecution({ exitCode, stdout: output, stderr: '', workspace });
    assert.equal(execution.status, 'failure');
    assert.deepEqual(targets(output, execution, workspaceFiles(workspace), await digestWorkspace(directory)), [scenario.title]);
  }
});

test('rejects misplaced top-level rows and section headers inside real assertion diagnostics', async (context) => {
  const directory = await fixture(context, {
    'misplaced.mjs': `import assert from 'node:assert/strict';\nimport { test } from 'node:test';\ntest('reject', function verify() { assert.equal(1, 2); });\n`,
  });
  const { output, exitCode } = run(directory, 'misplaced.mjs');
  assert.match(output, /    actual:/);
  const execution = classifyTestExecution({ exitCode, stdout: output, stderr: '', workspace: { cwd: directory, root: directory } });
  const namesFile = workspaceFiles({ cwd: directory, root: directory });
  assert.deepEqual(targets(output, execution, namesFile, await digestWorkspace(directory)), ['reject']);
  for (const injection of ['✖ wrong title (4ms)', '✖ failing tests:']) {
    const malformed = output.replace('    actual:', `${injection}\n    actual:`);
    assert.notEqual(malformed, output);
    assert.equal(targets(malformed, execution, namesFile, await digestWorkspace(directory)), undefined);
  }
});

test('rejects mixed-case skip and todo directives in labels with unrelated success', async (context) => {
  const directory = await fixture(context, {
    'directives.mjs': `import { test } from 'node:test';\ntest('#SKIP', () => {});\ntest('unrelated', () => {});\n`,
  });
  const { output, exitCode } = run(directory, 'directives.mjs');
  const execution = classifyTestExecution({ exitCode, stdout: output, stderr: '', workspace: { cwd: directory, root: directory } });
  assert.equal(execution.status, 'success');
  assert.equal(targets(output, execution, workspaceFiles({ cwd: directory, root: directory }), await digestWorkspace(directory)), undefined);

  for (const label of ['mixed #sKiP', 'mixed #  tOdO']) {
    const changed = output.replace('✔ #SKIP', `✔ ${label}`);
    assert.notEqual(changed, output);
    assert.equal(targets(changed, evidence(changed, 0), () => false, await digestWorkspace(directory)), undefined, changed);
  }
});

test('returns labels for multiple failures with an async object comparison', async (context) => {
  const directory = await fixture(context, {
    'objects.mjs': `import assert from 'node:assert/strict';\nimport { test } from 'node:test';\ntest('async object diff', async () => { await Promise.resolve(); assert.deepEqual({ actual: 1, nested: { value: 'before' } }, { actual: 2, nested: { value: 'after' } }); });\ntest('object comparison', () => assert.equal({ value: 1 }, { value: 1 }));\n`,
  });
  const { output, exitCode } = run(directory, 'objects.mjs');
  const workspace = { cwd: directory, root: directory };
  const execution = classifyTestExecution({ exitCode, stdout: output, stderr: '', workspace });
  assert.equal(execution.status, 'failure');
  assert.deepEqual(targets(output, execution, workspaceFiles(workspace), await digestWorkspace(directory)), ['async object diff', 'object comparison']);
});

test('requires the real workspace digest for assertion failures', async (context) => {
  const directory = await fixture(context, {
    'failure.mjs': `import assert from 'node:assert/strict';\nimport { test } from 'node:test';\ntest('failure', () => assert.equal(1, 2));\n`,
  });
  const { output, exitCode } = run(directory, 'failure.mjs');
  const workspace = { cwd: directory, root: directory };
  const execution = classifyTestExecution({ exitCode, stdout: output, stderr: '', workspace });
  const digest = createHash('sha256').update(await realpath(directory), 'utf8').digest('hex');
  const wrongDigest = createHash('sha256').update(await realpath(join(directory, '..')), 'utf8').digest('hex');
  const args = [output, execution, workspaceFiles(workspace)];
  assert.equal(Reflect.apply(nodeReproSpecTargets, undefined, [...args, undefined]), undefined);
  assert.equal(Reflect.apply(nodeReproSpecTargets, undefined, [...args, wrongDigest]), undefined);
  assert.deepEqual(Reflect.apply(nodeReproSpecTargets, undefined, [...args, digest]), ['failure']);
});
