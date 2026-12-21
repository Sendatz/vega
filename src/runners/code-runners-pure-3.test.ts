import assert from 'node:assert/strict';
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { fixture, put } from './code-runners.test.fixture.js';
import { runTsJsTypecheck } from './ts-js.js';

test('typechecks a standalone project through a cache-only extended config', async (context) => {
  const options = await fixture(context);
  const root = options.profile.worktreeRoot;
  await put(root, 'tsconfig.json', JSON.stringify({
    compilerOptions: { incremental: true, tsBuildInfoFile: 'local.tsbuildinfo', lib: ['es5'], types: [] },
  }));
  await put(root, 'index.ts', 'const title: string = 123;');
  const result = await runTsJsTypecheck(options);
  assert.equal(result.error, undefined);
  assert.deepEqual(result.findings.map(({ file, ruleId }) => [file, ruleId]), [['index.ts', 'TS2322']]);
  assert.ok(result.command.includes(join(options.svegaRoot, 'node_modules', 'typescript', 'bin', 'tsc')));
  assert.ok(result.command.includes(options.cachePaths.worktreeDir));
  assert.deepEqual((await readdir(root)).sort(), ['index.ts', 'tsconfig.json']);
  assert.deepEqual(await readdir(options.cachePaths.worktreeDir), []);
});

test('typechecks JavaScript when jsconfig enables checking', async (context) => {
  const options = await fixture(context);
  const root = options.profile.worktreeRoot;
  await put(root, 'jsconfig.json', JSON.stringify({ compilerOptions: { checkJs: true, lib: ['es5'], types: [] } }));
  await put(root, 'index.js', '/** @type {string} */\nconst title = 123;');
  const result = await runTsJsTypecheck(options);
  assert.equal(result.error, undefined);
  assert.deepEqual(result.findings.map(({ file, ruleId }) => [file, ruleId]), [['index.js', 'TS2322']]);
});
