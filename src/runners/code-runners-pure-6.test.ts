import assert from 'node:assert/strict';
import { readdir } from 'node:fs/promises';
import { test } from 'node:test';
import { fixture, put } from './code-runners.test.fixture.js';
import { runTsJsTypecheck } from './ts-js.js';

test('compiler trace output stays outside the target worktree', async (context) => {
  const options = await fixture(context);
  const root = options.profile.worktreeRoot;
  await put(root, 'tsconfig.json', JSON.stringify({ compilerOptions: { generateTrace: 'local-trace', lib: ['es5'], types: [] } }));
  await put(root, 'index.ts', 'export const value = 7;');
  const result = await runTsJsTypecheck(options);
  assert.equal(result.error, undefined);
  assert.deepEqual(result.findings, []);
  assert.deepEqual((await readdir(root)).sort(), ['index.ts', 'tsconfig.json']);
});

test('typechecks named project configurations referenced by a solution config', async (context) => {
  const options = await fixture(context);
  const root = options.profile.worktreeRoot;
  await put(root, 'tsconfig.json', JSON.stringify({
    files: [], references: [{ path: './packages/library/tsconfig.build.json' }],
  }));
  await put(root, 'packages/library/tsconfig.build.json', JSON.stringify({
    include: ['index.ts'], compilerOptions: { lib: ['es5'], types: [] },
  }));
  await put(root, 'packages/library/index.ts', 'export const label: string = 7;');
  const result = await runTsJsTypecheck({
    ...options, profile: { ...options.profile, workspaceRoots: ['packages/*'] },
  });
  assert.equal(result.error, undefined);
  assert.deepEqual(result.findings.map(({ file, ruleId }) => [file, ruleId]), [
    ['packages/library/index.ts', 'TS2322'],
  ]);
});
