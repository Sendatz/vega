import assert from 'node:assert/strict';
import { mkdir, readdir, realpath } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { describe, test } from 'node:test';
import { previewTestCommand, runGenericTest } from './generic.js';
import { runTsJsDepcruise, runTsJsTest, runTsJsTypecheck } from './ts-js.js';
import { fixture, put } from './code-runners.test.fixture.js';

describe('iso-1', { concurrency: 2 }, () => {
test('typechecks workspace configs with their local compiler and no executable shim', async (context) => {
  const options = await fixture(context);
  const root = options.profile.worktreeRoot;
  const workspaces = ['packages/front', 'packages/back'];
  await put(root, 'tsconfig.json', JSON.stringify({ files: [], references: workspaces.map((path) => ({ path })) }));
  const typescript = await realpath(join(options.svegaRoot, 'node_modules', 'typescript'));
  await put(root, 'node_modules/typescript/bin/tsc', `require(${JSON.stringify(join(typescript, 'bin', 'tsc'))});`);
  for (const workspace of workspaces) {
    await put(root, `${workspace}/tsconfig.json`, '{"compilerOptions":{"lib":["es5"],"types":[]},"include":["code/**/*.ts"]}');
    await put(root, `${workspace}/code/index.ts`, 'export const title: string = 123;');
  }
  const result = await runTsJsTypecheck({ ...options, trustStatus: 'trusted', profile: { ...options.profile, workspaceRoots: ['packages/*'] } });
  assert.equal(result.error, undefined);
  assert.deepEqual(result.findings.map(({ file }) => file).sort(), workspaces.map((w) => `${w}/code/index.ts`).sort());
  assert.ok(result.command.includes(join(root, 'node_modules', 'typescript', 'bin', 'tsc')));
  assert.deepEqual(await readdir(options.cachePaths.worktreeDir), []);
  assert.deepEqual((await readdir(join(root, workspaces[0] ?? ''))).sort(), ['code', 'tsconfig.json']);
});

test('dependency-cruiser checks workspace roots and skips repositories without a config', async (context) => {
  const fixtureOptions = await fixture(context);
  const root = fixtureOptions.profile.worktreeRoot;
  const options = { ...fixtureOptions, trustStatus: 'trusted' as const, profile: { ...fixtureOptions.profile, workspaceRoots: ['packages/*', 'missing'] } };
  assert.equal(await runTsJsDepcruise(options), undefined);
  await put(root, '.dependency-cruiser.cjs', `module.exports = { forbidden: [{ name: 'no-crossing', severity: 'error', from: { path: 'packages/web' }, to: { path: 'packages/common' } }] };`);
  await put(root, 'packages/common/index.js', 'exports.value = 123;');
  await put(root, 'packages/web/index.js', 'require("../common/index.js");');
  const result = await runTsJsDepcruise(options);
  assert.ok(result);
  assert.equal(result.error, undefined);
  assert.deepEqual(result.findings.map(({ file, ruleId }) => [file, ruleId]), [['packages/web/index.js', 'no-crossing']]);
  assert.match(result.command, /packages\/common packages\/web/);
  assert.doesNotMatch(result.command, /missing/);
});

test('dependency-cruiser keeps its cache out of the worktree when the config requests a local cache', async (context) => {
  const options = await fixture(context);
  const root = options.profile.worktreeRoot;
  await put(root, '.dependency-cruiser.js', 'module.exports = { forbidden: [], options: { cache: { folder: ".cruise-cache" } } };');
  await put(root, 'src/index.js', 'exports.value = 123;');
  const result = await runTsJsDepcruise({ ...options, trustStatus: 'trusted' });
  assert.ok(result);
  assert.equal(result.error, undefined);
  assert.deepEqual((await readdir(root)).sort(), ['.dependency-cruiser.js', 'src']);
});
});

describe('iso-2', { concurrency: 2 }, () => {
test('generic tests report process startup errors as results', async (context) => {
  const options = await fixture(context);
  const result = await runGenericTest({
    worktreeRoot: options.profile.worktreeRoot, mode: 'unit', trustStatus: 'trusted', spec: { command: 'printf "invalid"\0' },
  });
  assert.equal(result.status, 'error');
  assert.equal(result.exitCode, 1);
  assert.match(result.stderr, /null bytes/);
});

test('generic test file names are passed as one literal shell argument', async (context) => {
  const options = await fixture(context);
  const root = options.profile.worktreeRoot;
  const file = "some '$(touch injected)'.test.js";
  const testOptions = { worktreeRoot: root, mode: 'unit', spec: { command: "printf '%s'" }, file };
  const result = await runGenericTest({ ...testOptions, trustStatus: 'trusted' });
  assert.equal(result.status, 'pass', result.stderr);
  assert.equal(result.stdout, join(root, file));
  assert.equal(result.command, previewTestCommand(testOptions).command);
  assert.deepEqual(await readdir(root), []);
});
});

describe('env-2', { concurrency: 1 }, () => {
test('test subprocesses strip receipt signing keys from parent and mode environments', async (context) => {
  const options = await fixture(context);
  const root = options.profile.worktreeRoot;
  const keys = ['SVEGA_SIGNING_KEY', 'SVEGA_VERIFIER_SIGNING_KEY', 'SVEGA_ROOT_SIGNING_KEY'];
  for (const key of keys) {
    const previous = process.env[key];
    process.env[key] = 'parent-fixture';
    context.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
  }
  await put(root, 'probe.cjs', `process.stdout.write(JSON.stringify(${JSON.stringify(keys)}.map((key) => key in process.env)));`);
  const result = await runGenericTest({ worktreeRoot: root, mode: 'unit', trustStatus: 'trusted', cacheRoot: options.cachePaths.rootDir, spec: { command: 'node probe.cjs', env: { SVEGA_VERIFIER_SIGNING_KEY: 'mode-fixture' } } });
  assert.equal(result.status, 'pass', result.stderr);
  assert.equal(result.stdout, '[false,false,false]');
  const builtIn = await runTsJsTest({ worktreeRoot: root, mode: 'unit', file: 'probe.cjs', cacheRoot: options.cachePaths.rootDir });
  assert.equal(builtIn.status, 'pass', builtIn.stderr);
  assert.match(builtIn.stdout, /\[false,false,false\]/);
});
});

describe('iso-3', { concurrency: 2 }, () => {
test('generic tests use and clean up temporary directories outside the worktree', async (context) => {
  const options = await fixture(context);
  const root = options.profile.worktreeRoot;
  const cacheRoot = options.cachePaths.rootDir;
  const testOptions = { worktreeRoot: root, mode: 'migration-check', trustStatus: 'trusted', cacheRoot,
    spec: { command: 'test -d "$TMPDIR" && test -d "$XDG_CACHE_HOME" && printf "%s\\n" "$TMPDIR" "$XDG_CACHE_HOME"', env: { TMPDIR: root, XDG_CACHE_HOME: root } },
  } as const;
  const blocked = await runGenericTest({ ...testOptions, cacheRoot: join(root, 'forbidden-cache') });
  assert.equal(blocked.status, 'error');
  assert.match(blocked.stderr, /outside the target worktree/);
  const result = await runGenericTest(testOptions);
  assert.equal(result.status, 'pass', result.stderr);
  const directories = result.stdout.trim().split('\n');
  assert.equal(new Set(directories).size, 2);
  const canonicalCache = await realpath(cacheRoot);
  for (const directory of directories) {
    assert.ok(directory.startsWith(`${canonicalCache}/`));
    await assert.rejects(readdir(directory), { code: 'ENOENT' });
  }
  assert.deepEqual(await readdir(root), []);
});

test('read-only generic tests block worktree writes on macOS', { skip: process.platform !== 'darwin' }, async (context) => {
  const options = await fixture(context);
  const root = join(options.profile.worktreeRoot, 'worktree with "quotes"');
  await mkdir(root);
  const testOptions = {
    worktreeRoot: root, mode: 'migration-check', trustStatus: 'trusted', cacheRoot: options.cachePaths.rootDir,
    spec: { command: 'touch "$TMPDIR/allowed" && printf "started" && touch denied', readOnlyWorktree: true },
  } as const;
  assert.equal(previewTestCommand(testOptions).readOnlyWorktree, true);
  const result = await runGenericTest(testOptions);
  assert.equal(result.stdout, 'started');
  assert.equal(result.status, 'fail');
  assert.match(result.stderr, /operation not permitted|permission denied/i);
  assert.deepEqual(await readdir(root), []);
});

test('macOS read-only mode exempts Docker when it is the only command', { skip: process.platform !== 'darwin' }, async (context) => {
  const options = await fixture(context);
  const root = options.profile.worktreeRoot;
  const bin = join(dirname(root), 'bin with spaces');
  await put(bin, 'docker', '#!/bin/sh\ntouch from-docker\n', 0o700);
  const docker = `"${join(bin, 'docker')}" run 'fixture && test'`;
  const testOptions = { worktreeRoot: root, mode: 'migration-check', trustStatus: 'trusted', cacheRoot: options.cachePaths.rootDir } as const;
  const exempt = await runGenericTest({ ...testOptions, spec: { command: docker, readOnlyWorktree: true } });
  assert.equal(exempt.status, 'pass', exempt.stderr);
  assert.deepEqual(await readdir(root), ['from-docker']);
  const chained = await runGenericTest({ ...testOptions, spec: { command: `${docker} && touch denied`, readOnlyWorktree: true } });
  assert.equal(chained.status, 'fail');
  assert.deepEqual(await readdir(root), ['from-docker']);
});
});
