import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import { fixture, put } from './code-runners.test.fixture.js';
import { runTsJsTypecheck } from './ts-js.js';

test('untrusted TypeScript checks use the bundled compiler even if a local one exists', async (context) => {
  const options = await fixture(context);
  const root = options.profile.worktreeRoot;
  await put(root, 'tsconfig.json', '{"compilerOptions":{"lib":["es5"],"types":[]}}');
  await put(root, 'index.ts', 'export const value: string = 123;');
  await put(root, 'node_modules/typescript/bin/tsc', '// Compiler fixture');
  const untrusted = { ...options, trustStatus: 'untrusted' as const };
  const result = await runTsJsTypecheck(untrusted);
  assert.equal(result.error, undefined);
  assert.deepEqual(result.findings.map(({ ruleId }) => ruleId), ['TS2322']);
  assert.ok(!result.command.includes(join(root, 'node_modules')));
});

test('bundled TypeScript 6 typechecks Temporal APIs cleanly in untrusted repositories', async (context) => {
  const options = await fixture(context);
  const root = options.profile.worktreeRoot;
  await put(root, 'package.json', JSON.stringify({ devDependencies: { typescript: '^6.0.0' } }));
  await put(root, 'tsconfig.json', JSON.stringify({
    compilerOptions: { target: 'ESNext', lib: ['ESNext'], types: [], module: 'NodeNext', moduleResolution: 'NodeNext', strict: true },
  }));
  await put(root, 'index.ts', [
    'export const today: Temporal.PlainDate = Temporal.Now.plainDateISO();',
    'export const epoch: Temporal.Instant = Temporal.Instant.from("2026-01-01T00:00:00Z");',
  ].join('\n'));
  const result = await runTsJsTypecheck({ ...options, trustStatus: 'untrusted' });
  assert.equal(result.error, undefined);
  assert.deepEqual(result.findings, []);
});
