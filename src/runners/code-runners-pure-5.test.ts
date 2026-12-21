import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fixture, put } from './code-runners.test.fixture.js';
import { runTsJsTypecheck } from './ts-js.js';

test('bundled TypeScript 6 preserves TS 5 @types, legacy options, and composite rootDir without false errors', async (context) => {
  const options = await fixture(context);
  const root = options.profile.worktreeRoot;
  await put(root, 'package.json', JSON.stringify({ devDependencies: { typescript: '^5.8.0' } }));
  await put(root, 'node_modules/@types/custom-global/index.d.ts', 'declare const CUSTOM_GLOBAL: string;\n');
  await put(root, 'tsconfig.json', JSON.stringify({
    compilerOptions: { target: 'ES2022', lib: ['ES2022'], module: 'CommonJS', moduleResolution: 'node', baseUrl: '.', composite: true },
    include: ['src/**/*.ts'],
  }));
  await put(root, 'src/index.ts', 'export const label: string = CUSTOM_GLOBAL;');
  const result = await runTsJsTypecheck({ ...options, trustStatus: 'untrusted' });
  assert.equal(result.error, undefined);
  assert.deepEqual(result.findings, []);
});

test('bundled TypeScript 6 respects TS 6 default empty types for repositories declaring TypeScript 6+', async (context) => {
  const options = await fixture(context);
  const root = options.profile.worktreeRoot;
  await put(root, 'package.json', JSON.stringify({ devDependencies: { typescript: '^6.0.3' } }));
  await put(root, 'node_modules/@types/custom-global/index.d.ts', 'declare const CUSTOM_GLOBAL: string;\n');
  await put(root, 'tsconfig.json', JSON.stringify({ compilerOptions: { target: 'ESNext', lib: ['ESNext'], strict: true } }));
  await put(root, 'index.ts', 'export const label: string = CUSTOM_GLOBAL;');
  const result = await runTsJsTypecheck({ ...options, trustStatus: 'untrusted' });
  assert.equal(result.error, undefined);
  assert.deepEqual(result.findings.map(({ ruleId }) => ruleId), ['TS2304']);
});
