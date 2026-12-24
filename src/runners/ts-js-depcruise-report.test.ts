import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { fixture, put } from './code-runners.test.fixture.js';
import { runTsJsDepcruise } from './ts-js.js';

const warning = { from: 'src/a.ts', to: 'src/b.ts', rule: { name: 'layers', severity: 'warn' } };
const report = (violations: readonly unknown[]) => JSON.stringify({ summary: { violations } });

async function cruiser(context: TestContext) {
  const options = await fixture(context);
  await put(options.profile.worktreeRoot, '.dependency-cruiser.cjs', 'module.exports = {};');
  return async (stdout: string, exitCode: number | null = 0, stderr = '') => {
    const result = await runTsJsDepcruise({
      ...options, trustStatus: 'trusted', executor: async () => ({ exitCode, stdout, stderr }),
    });
    assert.ok(result);
    return { findings: result.findings.map(({ ruleId, severity }) => [ruleId, severity]), error: result.error };
  };
}

test('dependency-cruiser keeps valid findings and errors on partially malformed reports', async (context) => {
  const check = await cruiser(context);
  const malformed = 'dependency-cruiser returned malformed entries in its depcruise-json report.';
  for (const exitCode of [0, 1]) {
    assert.deepEqual(await check(report([warning, {}]), exitCode), { findings: [['layers', 'warn']], error: malformed });
  }
  assert.deepEqual(await check(report([{}])), { findings: [], error: malformed });
  assert.deepEqual(await check(report([{ ...warning, rule: { name: 'x', severity: 'fatal' } }])), { findings: [], error: malformed });
});

test('dependency-cruiser accepts proper warning and empty reports', async (context) => {
  const check = await cruiser(context);
  assert.deepEqual(await check(report([warning])), { findings: [['layers', 'warn']], error: undefined });
  assert.deepEqual(await check(report([])), { findings: [], error: undefined });
  assert.deepEqual(await check('{"modules":[]}'), { findings: [], error: undefined });
});

test('dependency-cruiser keeps errors for failed runs and unusable reports', async (context) => {
  const check = await cruiser(context);
  const unusable = (exit: number) => `dependency-cruiser did not produce a usable report (exit ${exit}).`;
  assert.deepEqual(await check(report([]), 1, 'boom'), { findings: [], error: `${unusable(1)} boom` });
  assert.deepEqual(await check(report([{}]), 2), { findings: [], error: unusable(2) });
  assert.deepEqual(await check('', 0, report([warning])), { findings: [], error: `${unusable(0)} ${report([warning])}` });
  assert.deepEqual(await check('', null, 'spawn failed'), { findings: [], error: 'spawn failed' });
});
