import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, realpath, rm } from 'node:fs/promises';
import { delimiter, dirname, join } from 'node:path';
import { describe, test, type TestContext } from 'node:test';
import { resolveCacheRoot } from '../core/cache.js';
import { previewTestCommand, runGenericTest } from './generic.js';
import { runTsJsDepcruise, runTsJsTest, runTsJsTypecheck } from './ts-js.js';
import { fixture, put } from './code-runners.test.fixture.js';

describe('iso-1', { concurrency: 2 }, () => {
test('Vue typechecking selects a local vue-tsc and extends the app config outside the worktree', async (context) => {
  const options = await fixture(context);
  const root = options.profile.worktreeRoot;
  await put(root, 'tsconfig.json', JSON.stringify({ files: [] }));
  await put(root, 'tsconfig.app.json', JSON.stringify({ include: ['src/**/*.vue'], compilerOptions: { incremental: true, tsBuildInfoFile: 'local.tsbuildinfo' } }));
  await put(root, 'src/App.vue', '<template>{{ greeting }}</template>');
  await put(root, 'node_modules/vue-tsc/bin/vue-tsc.js', `const { readFileSync } = require('node:fs');
const { isAbsolute, join, relative } = require('node:path');
const project = process.argv[process.argv.indexOf('--project') + 1];
const config = JSON.parse(readFileSync(project, 'utf8'));
const root = process.cwd();
if (!isAbsolute(project) || !relative(root, project).startsWith('..')
    || relative(root, config.extends) !== 'tsconfig.app.json'
    || !config.compilerOptions.noEmit || !relative(root, config.compilerOptions.tsBuildInfoFile).startsWith('..')
    || !config.files.some((file) => relative(root, file) === join('src', 'App.vue'))) {
  process.stderr.write('Unexpected Vue config: ' + JSON.stringify(config));
  process.exit(2);
}
process.stdout.write('src/App.vue(1,15): error TS2339: Greeting is missing.');
process.exitCode = 1;
`);
  const vue = { ...options, profile: { ...options.profile, stack: 'vue' as const } };
  const blocked = await runTsJsTypecheck({ ...vue, trustStatus: 'untrusted' });
  assert.match(blocked.error ?? '', /vue-tsc.*svega trust approve/);
  assert.deepEqual(blocked.findings, []);
  const result = await runTsJsTypecheck({ ...vue, trustStatus: 'trusted' });
  assert.equal(result.tool, 'vue-tsc');
  assert.equal(result.error, undefined);
  assert.deepEqual(result.findings.map(({ tool, file, ruleId }) => [tool, file, ruleId]), [['vue-tsc', 'src/App.vue', 'TS2339']]);
  assert.deepEqual(await readdir(options.cachePaths.worktreeDir), []);
  assert.deepEqual((await readdir(root)).sort(), ['node_modules', 'src', 'tsconfig.app.json', 'tsconfig.json']);
});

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

test('dependency-cruiser accepts structured module reports from a local JavaScript entrypoint', async (context) => {
  const options = await fixture(context);
  const root = options.profile.worktreeRoot;
  await put(root, '.dependency-cruiser.cjs', 'module.exports = {};');
  await put(root, 'node_modules/dependency-cruiser/package.json', '{"exports": {}}');
  await put(root, 'node_modules/dependency-cruiser/bin/dependency-cruise.mjs', `process.stdout.write('{"modules":[{"source":"app.js","dependencies":[{"resolved":"shared.js","rules":[{"name":"layers","severity":"error"}]}]}]}'); process.exitCode = 1;`);
  const result = await runTsJsDepcruise({ ...options, trustStatus: 'trusted' });
  assert.ok(result);
  assert.equal(result.error, undefined);
  assert.deepEqual(result.findings.map(({ file, ruleId }) => [file, ruleId]), [['app.js', 'layers']]);
});

test('dependency-cruiser runs a target that only installs the renamed v18 executable', async (context) => {
  const options = await fixture(context);
  const root = options.profile.worktreeRoot;
  await put(root, '.dependency-cruiser.cjs', 'module.exports = {};');
  await put(root, 'node_modules/dependency-cruiser/package.json', '{"exports": {}}');
  await put(root, 'node_modules/dependency-cruiser/bin/dependency-cruiser.mjs', `process.stdout.write('{"modules":[{"source":"renamed-app.js","dependencies":[{"resolved":"shared.js","rules":[{"name":"renamed-boundary","severity":"error"}]}]}]}'); process.exitCode = 1;`);
  const result = await runTsJsDepcruise({ ...options, trustStatus: 'trusted' });
  assert.ok(result);
  assert.equal(result.error, undefined);
  assert.deepEqual(result.findings.map(({ file, ruleId }) => [file, ruleId]), [['renamed-app.js', 'renamed-boundary']]);
});

async function selectedCruiser(context: TestContext, parentStems: readonly string[], childStems: readonly string[]) {
  await mkdir(resolveCacheRoot(), { recursive: true });
  const parent = await mkdtemp(join(resolveCacheRoot(), 'svega-cruiser-lookup-'));
  context.after(() => rm(parent, { recursive: true, force: true }));
  const root = join(parent, 'child');
  await put(root, '.dependency-cruiser.cjs', 'module.exports = {};');
  for (const [directory, owner, stems] of [[parent, 'parent', parentStems], [root, 'child', childStems]] as const) {
    for (const stem of stems) {
      const report = { modules: [{ source: 'app.js', dependencies: [{ resolved: 'shared.js', rules: [{ name: `${owner}:${stem}`, severity: 'error' }] }] }] };
      await put(directory, 'node_modules/dependency-cruiser/package.json', '{"exports": {}}');
      await put(directory, `node_modules/dependency-cruiser/bin/${stem}.mjs`, `process.stdout.write(${JSON.stringify(JSON.stringify(report))}); process.exitCode = 1;`);
    }
  }
  const options = await fixture(context);
  const result = await runTsJsDepcruise({ ...options, profile: { ...options.profile, worktreeRoot: root }, trustStatus: 'trusted' });
  assert.equal(result?.error, undefined);
  return result?.findings[0]?.ruleId;
}

test('dependency-cruiser prefers a nested v18 executable over a parent v17 one', async (context) => {
  assert.equal(await selectedCruiser(context, ['dependency-cruise'], ['dependency-cruiser']), 'child:dependency-cruiser');
});

test('dependency-cruiser prefers a nested v17 executable over a parent v18 one', async (context) => {
  assert.equal(await selectedCruiser(context, ['dependency-cruiser'], ['dependency-cruise']), 'child:dependency-cruise');
});

test('dependency-cruiser prefers the v17 executable when one package has both', async (context) => {
  assert.equal(await selectedCruiser(context, [], ['dependency-cruiser', 'dependency-cruise']), 'child:dependency-cruise');
});

test('dependency-cruiser uses an ancestor installation when the target has none', async (context) => {
  assert.equal(await selectedCruiser(context, ['dependency-cruiser'], []), 'parent:dependency-cruiser');
});
});

describe('env-1', { concurrency: 1 }, () => {
test('dispatches tests through the selected package manager with isolated environment directories', async (context) => {
  const options = await fixture(context);
  const { rootDir } = options.cachePaths;
  const root = options.profile.worktreeRoot;
  await put(root, 'package.json', JSON.stringify({ scripts: { test: 'fixture' } }));
  await put(root, 'pnpm-lock.yaml', '');
  const binDir = join(rootDir, 'bin & tools');
  await mkdir(binDir, { recursive: true });
  const cachePrefix = join(await realpath(rootDir), 'test-');
  const originalPath = process.env.PATH;
  process.env.PATH = [binDir, originalPath].join(delimiter);
  context.after(() => {
    if (originalPath === undefined) delete process.env.PATH;
    else process.env.PATH = originalPath;
  });
  const scratchPaths = new Set<string>();
  for (const manager of ['pnpm', 'yarn', 'bun', 'npm'] as const) {
    const script = `
const { writeFileSync } = require('node:fs');
const { join } = require('node:path');
for (const folder of [process.env.TMPDIR, process.env.XDG_CACHE_HOME]) {
  writeFileSync(join(folder, '${manager}.tmp'), '');
}
process.stdout.write(JSON.stringify({ args: process.argv.slice(2), tmp: process.env.TMPDIR, cache: process.env.XDG_CACHE_HOME }));
`;
    if (process.platform === 'win32') {
      await put(binDir, `${manager}.cjs`, script);
      await put(binDir, `${manager}.cmd`, '@echo off\r\nnode "%~dpn0.cjs" %*\r\n');
    } else {
      await put(binDir, manager, `#!/usr/bin/env node\n${script}`, 0o700);
    }
    const filename = join(root, 'case with spaces & (%) !.test.js');
    const result = await runTsJsTest({ worktreeRoot: root, mode: 'unit', packageManager: manager, cacheRoot: rootDir, file: filename });
    assert.equal(result.status, 'pass', result.stderr);
    assert.equal(result.tool, 'generic-test');
    assert.match(result.command, new RegExp(`^${manager} test`));
    const report: { args: string[]; tmp: string; cache: string } = JSON.parse(result.stdout);
    assert.deepEqual(report.args, manager === 'npm' ? ['test', '--', filename] : ['test', filename]);
    for (const path of [report.tmp, report.cache]) {
      assert.ok(path.startsWith(cachePrefix));
      scratchPaths.add(path);
      await assert.rejects(readdir(path), { code: 'ENOENT' });
    }
  }
  assert.equal(scratchPaths.size, 8);
  assert.deepEqual((await readdir(root)).sort(), ['package.json', 'pnpm-lock.yaml']);
});
});

describe('iso-2', { concurrency: 2 }, () => {
test('uses local Vitest or Jest when installed and native Node when no test script is declared', async (context) => {
  const options = await fixture(context);
  const root = options.profile.worktreeRoot;
  const file = 'test/check.test.cjs';
  await put(root, file, `require('node:test')('native runner executes', () => {});`);
  const testOptions = { worktreeRoot: root, mode: 'unit' as const, cacheRoot: options.cachePaths.rootDir, file };
  const native = await runTsJsTest(testOptions);
  assert.equal(native.tool, 'node-test');
  assert.equal(native.status, 'pass', native.stderr);
  assert.match(native.stdout, /native runner executes/);

  for (const tool of ['jest', 'vitest'] as const) {
    const entrypoint = tool === 'jest' ? 'jest/bin/jest.js' : 'vitest/vitest.mjs';
    await put(root, `node_modules/${entrypoint}`, 'process.stdout.write(JSON.stringify(process.argv.slice(2)));');
    const result = await runTsJsTest({ ...testOptions, packageManager: 'pnpm' });
    assert.equal(result.tool, tool);
    assert.equal(result.status, 'pass', result.stderr);
    const args: unknown = JSON.parse(result.stdout);
    assert.deepEqual(args, tool === 'vitest' ? ['run', '--no-cache', join(root, file)] : ['--no-cache', '--runTestsByPath', join(root, file)]);
  }
});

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
