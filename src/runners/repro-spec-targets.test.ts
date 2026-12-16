import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { test, type TestContext } from 'node:test';
import { ensureDir, resolveCacheRoot } from '../core/cache.js';
import type { TestExecutionEvidence } from '../types.js';
import { workspaceFiles } from './report-files.js';
import { classifyTestExecution } from './test-evidence.js';
import { nodeReproSpecTargets } from './repro-spec-targets.js';

const SAMPLE_ROOT = await realpath(process.cwd());
const SAMPLE_FRAME = pathToFileURL(join(SAMPLE_ROOT, 'sample.cjs')).href;
const SAMPLE_DIGEST = createHash('sha256').update(SAMPLE_ROOT, 'utf8').digest('hex');

const SAMPLE_FAILURE = String.raw`✖ answer is 42 (0.570708ms)
﹣ not executed (0.082958ms) # SKIP
✔ first #a \ name (0.049417ms)
ℹ tests 3
ℹ suites 0
ℹ pass 1
ℹ fail 1
ℹ cancelled 0
ℹ skipped 1
ℹ todo 0
ℹ duration_ms 32.603375

✖ failing tests:

test at sample.cjs:2:1
✖ answer is 42 (0.570708ms)
  AssertionError [ERR_ASSERTION]: Expected values to be strictly equal:

  41 !== 42

      at TestContext.<anonymous> (${SAMPLE_FRAME}:2:32)
      at Test.runInAsyncScope (node:async_hooks:214:14)
      at Test.run (node:internal/test_runner/test:1047:25)
      at Test.start (node:internal/test_runner/test:944:17)
      at startSubtestAfterBootstrap (node:internal/test_runner/harness:296:17) {
    generatedMessage: true,
    code: 'ERR_ASSERTION',
    actual: 41,
    expected: 42,
    operator: 'strictEqual'
  }
`;

const SAMPLE_PASS = String.raw`✔ answer is 42 (0.387041ms)
✔ unrelated (0.091166ms)
ℹ tests 2
ℹ suites 0
ℹ pass 2
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
ℹ duration_ms 48.388292
`;

const SAMPLE_FAILURE_24 = String.raw`✖ answer is 42 (1.2225ms)
﹣ not executed (0.087834ms) # SKIP
✔ first #a \ name (0.089958ms)
ℹ tests 3
ℹ suites 0
ℹ pass 1
ℹ fail 1
ℹ cancelled 0
ℹ skipped 1
ℹ todo 0
ℹ duration_ms 62.290708

✖ failing tests:

test at sample.cjs:2:1
✖ answer is 42 (1.2225ms)
  AssertionError [ERR_ASSERTION]: Expected values to be strictly equal:

  41 !== 42

      at TestContext.<anonymous> (${SAMPLE_FRAME}:2:32)
      at Test.runInAsyncScope (node:async_hooks:214:14)
      at Test.run (node:internal/test_runner/test:1432:25)
      at Test.start (node:internal/test_runner/test:1292:17)
      at startSubtestAfterBootstrap (node:internal/test_runner/harness:358:17) {
    generatedMessage: true,
    code: 'ERR_ASSERTION',
    actual: 41,
    expected: 42,
    operator: 'strictEqual',
    diff: 'simple'
  }
`;

function evidence(output: string, exitCode: number): TestExecutionEvidence {
  const workspace = { cwd: process.cwd(), root: process.cwd() };
  return classifyTestExecution({ exitCode, stdout: output, stderr: '', workspace });
}

function targets(
  output: string,
  execution: TestExecutionEvidence,
  namesFile: Parameters<typeof nodeReproSpecTargets>[2],
  workspaceDigest: string | undefined,
): readonly string[] | undefined {
  return nodeReproSpecTargets(output, execution, namesFile, workspaceDigest);
}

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

test('uses full complete evidence for Node 22 and Node 24 flat spec samples', () => {
  const oldEvidence = evidence(SAMPLE_FAILURE, 1);
  assert.equal(oldEvidence.status, 'failure');
  assert.deepEqual(targets(SAMPLE_FAILURE, oldEvidence, () => false, SAMPLE_DIGEST), ['answer is 42']);

  const modernEvidence = evidence(SAMPLE_FAILURE_24, 1);
  assert.equal(modernEvidence.status, 'failure');
  assert.deepEqual(targets(SAMPLE_FAILURE_24, modernEvidence, () => false, SAMPLE_DIGEST), ['answer is 42']);
});

test('accepts the smallest complete one-test report', () => {
  const output = '✔ one (1ms)\nℹ tests 1\nℹ suites 0\nℹ pass 1\nℹ fail 0\nℹ cancelled 0\nℹ skipped 0\nℹ todo 0\nℹ duration_ms 2\n';
  const execution = evidence(output, 0);
  assert.equal(execution.status, 'success');
  assert.deepEqual(targets(output, execution, () => false, undefined), ['one']);
});

test('accepts genuine extra passing tests while excluding skipped and file points', () => {
  const output = SAMPLE_FAILURE.replace('ℹ tests 3', 'ℹ tests 4')
    .replace('ℹ pass 1', 'ℹ pass 2')
    .replace('ℹ skipped 1', 'ℹ skipped 1')
    .replace('✔ first #a \\ name (0.049417ms)', '✔ first #a \\ name (0.049417ms)\n✔ extra test (0.02ms)');
  const run = evidence(output, 1);
  assert.deepEqual(targets(output, run, () => false, SAMPLE_DIGEST), ['answer is 42']);
  const green = SAMPLE_PASS;
  assert.deepEqual(targets(green, evidence(green, 0), (name: string) => name === 'answer is 42', undefined), undefined);
});

test('rejects mismatched, repeated, malformed, truncated, nested, and duplicated reports', () => {
  const failures = [
    SAMPLE_FAILURE.replace('✖ answer is 42 (0.570708ms)\n  AssertionError', '✖ other (0.570708ms)\n  AssertionError'),
    SAMPLE_FAILURE.replace('ℹ pass 1', 'ℹ pass 2'),
    SAMPLE_FAILURE.replace('AssertionError [ERR_ASSERTION]', 'Error'),
    SAMPLE_FAILURE.replace('test at sample.cjs:2:1\n', ''),
    SAMPLE_FAILURE.replace('ℹ duration_ms 32.603375', 'ℹ duration_ms nope'),
    SAMPLE_FAILURE.replace('ℹ cancelled 0', 'ℹ cancelled 1'),
    SAMPLE_FAILURE.slice(0, SAMPLE_FAILURE.indexOf('✖ failing tests:')),
    `${SAMPLE_PASS}\n${SAMPLE_PASS}`,
    SAMPLE_PASS.replace('ℹ suites 0', 'ℹ suites 1'),
    SAMPLE_PASS.replace('✔ unrelated', '▶ suite\n  ✔ unrelated'),
    SAMPLE_PASS.replace('✔ unrelated', '✔ answer is 42'),
    SAMPLE_PASS.replace('✔ unrelated (0.091166ms)', '✔  (0.091166ms)'),
    SAMPLE_PASS.replace('✔ unrelated (0.091166ms)', '✔ unrelated (0.091166ms) # SKIP'),
    SAMPLE_PASS.replace('✔ unrelated (0.091166ms)', '✔ unrelated (0.091166ms)\ncontinuation'),
    SAMPLE_PASS.replace('ℹ duration_ms 48.388292', 'ℹ duration_ms Infinity'),
  ];
  for (const output of failures) {
    const run = evidence(output, output.includes('✖') ? 1 : 0);
    assert.equal(targets(output, run, () => false, SAMPLE_DIGEST), undefined, output);
  }
});

test('rejects load and syntax failures even when the summary contains an assertion-shaped label', () => {
  const load = `✖ AssertionError [ERR_ASSERTION] (1ms)\nℹ tests 1\nℹ suites 0\nℹ pass 0\nℹ fail 1\nℹ cancelled 0\nℹ skipped 0\nℹ todo 0\nℹ duration_ms 1\n\n✖ failing tests:\n\n✖ AssertionError [ERR_ASSERTION] (1ms)\n  Error [ERR_MODULE_NOT_FOUND]: missing\n`;
  assert.equal(targets(load, evidence(load, 1), () => false, SAMPLE_DIGEST), undefined);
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

test('rejects truncated assertion diagnostics and misleading assertion text', () => {
  const truncated = SAMPLE_FAILURE.replace(
    '  AssertionError [ERR_ASSERTION]: Expected values to be strictly equal:',
    '  Error: setup failed',
  ).replace(/\n  41 !== 42[\s\S]*$/, '\n',
  );
  assert.equal(targets(truncated, evidence(truncated, 1), () => false, SAMPLE_DIGEST), undefined);

  const misleading = SAMPLE_FAILURE.replace(
    '  AssertionError [ERR_ASSERTION]: Expected values to be strictly equal:',
    "  Error: setup failed\n  AssertionError [ERR_ASSERTION]: blocked\n    code: 'ERR_ASSERTION',",
  );
  assert.equal(targets(misleading, evidence(misleading, 1), () => false, SAMPLE_DIGEST), undefined);

  const truncatedObject = SAMPLE_FAILURE.replace(/\n  }\n$/, '\n');
  assert.equal(targets(truncatedObject, evidence(truncatedObject, 1), () => false, SAMPLE_DIGEST), undefined);

  const trailingJunk = SAMPLE_FAILURE.replace('\n  }\n', '\n  }\noops\n');
  assert.equal(targets(trailingJunk, evidence(trailingJunk, 1), () => false, SAMPLE_DIGEST), undefined);
});

test('does not infer directives from labels or merge skip and todo counts', () => {
  const skippedLabel = '✔ answer # SKIP (0.1ms)\n✔ extra (0.2ms)\nℹ tests 2\nℹ suites 0\nℹ pass 2\nℹ fail 0\nℹ cancelled 0\nℹ skipped 0\nℹ todo 0\nℹ duration_ms 1\n';
  assert.equal(targets(skippedLabel, evidence(skippedLabel, 0), () => false, undefined), undefined);

  const wrongDirectiveCount = SAMPLE_PASS
    .replace('✔ answer is 42 (0.387041ms)', '﹣ answer is 42 (0.387041ms) # TODO')
    .replace('ℹ pass 2', 'ℹ pass 1')
    .replace('ℹ skipped 0', 'ℹ skipped 1');
  assert.equal(targets(wrongDirectiveCount, evidence(wrongDirectiveCount, 0), () => false, undefined), undefined);
});

test('accepts a real assertion stack from a named function', () => {
  const named = SAMPLE_FAILURE.replace(
    'at TestContext.<anonymous> (',
    'at TestContext.checkAnswer (',
  );
  assert.deepEqual(targets(named, evidence(named, 1), () => false, SAMPLE_DIGEST), ['answer is 42']);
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
