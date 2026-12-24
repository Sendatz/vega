import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { fixture, put } from './code-runners.test.fixture.js';
import type { GenericCommandExecutor } from './generic.js';
import { runTsJsDepcruise, runTsJsTest, runTsJsTypecheck } from './ts-js.js';

const emptyReport = JSON.stringify({ summary: { violations: [] } });
const warningReport = JSON.stringify({ summary: { violations: [{ from: 'a', to: 'b', rule: { name: 'layers', severity: 'warn' } }] } });

const returning = (exitCode: number | null, timedOut: boolean | undefined, stdout: string | Buffer, stderr = ''): GenericCommandExecutor =>
  async () => ({ exitCode, stdout, stderr: Buffer.from(stderr), ...(timedOut === undefined ? {} : { timedOut }) });

async function trusted(context: TestContext) {
  const options = await fixture(context);
  await put(options.profile.worktreeRoot, '.dependency-cruiser.cjs', 'module.exports = {};');
  return { ...options, trustStatus: 'trusted' as const };
}

test('a timed out dependency check is an error whatever exit code the executor reports', async (context) => {
  const options = await trusted(context);
  for (const exitCode of [0, 1, null]) {
    const result = await runTsJsDepcruise({ ...options, executor: returning(exitCode, true, Buffer.from(warningReport), 'partial') });
    assert.equal(result?.error, 'command timed out\npartial');
    assert.deepEqual(result?.findings.map(({ ruleId }) => ruleId), ['layers']);
  }
});

test('a dependency check that did not time out still passes with or without the status', async (context) => {
  const options = await trusted(context);
  for (const timedOut of [false, undefined]) {
    const result = await runTsJsDepcruise({ ...options, executor: returning(0, timedOut, emptyReport) });
    assert.equal(result?.error, undefined);
  }
});

test('timed out typecheck and test commands are errors on exit zero', async (context) => {
  const options = await trusted(context);
  const root = options.profile.worktreeRoot;
  await put(root, 'tsconfig.json', '{"files":["a.ts"]}');
  await put(root, 'a.ts', 'export const a = 1;\n');
  await put(root, 'node_modules/typescript/bin/tsc', '');
  const executor = returning(0, true, '', 'partial');
  assert.equal((await runTsJsTypecheck({ ...options, executor })).error, 'command timed out\npartial');
  const run = await runTsJsTest(
    { worktreeRoot: root, mode: 'unit', trustStatus: 'trusted', cacheRoot: options.cachePaths.worktreeDir }, {}, undefined, executor,
  );
  assert.deepEqual([run.status, run.exitCode, run.stderr], ['error', 1, 'command timed out\npartial']);
});
