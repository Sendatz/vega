import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { resolveCachePaths, resolveCacheRoot } from '../core/cache.js';
import { parseDepcruiseJson, parseTscOutput } from '../core/finding-parsers.js';
import { mergePolicyPacks } from '../core/policy-pack.js';
import { applyRatchet, buildBaselineSnapshot } from '../core/ratchet.js';
import { defaultTrustStorePath, saveTrustStore } from '../core/trust.js';
import type { FindingParserId, GateTool, StaticCheckOptions } from '../types.js';
import { previewTestCommand, runGenericCustomChecks, runGenericTest } from './generic.js';
import {
  runGenericJsSyntaxCheck, runTsJsDepcruise, runTsJsPolicyAudit, runTsJsStaticChecks, runTsJsTest,
  runTsJsTypecheck,
} from './ts-js.js';

async function fixture(context: TestContext): Promise<StaticCheckOptions> {
  const directory = await mkdtemp(join(tmpdir(), 'svega-code-runners-'));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const worktreeRoot = join(directory, 'target');
  await mkdir(worktreeRoot);
  return {
    profile: {
      stack: 'node-ts', worktreeRoot, worktreeId: 'fixture', projectName: 'fixture',
      baseRef: 'HEAD', baseSha: 'base',
      scope: { baseRef: 'HEAD', baseSha: 'base', changedFiles: [], changedLines: new Map() },
      workspaceRoots: [], policyPreset: 'standard',
    },
    cachePaths: resolveCachePaths('node-ts', 'fixture', { SVEGA_CACHE_DIR: join(directory, 'cache') }),
    svegaRoot: fileURLToPath(new URL('../..', import.meta.url)),
  };
}

async function put(root: string, file: string, contents: string, mode?: number): Promise<void> {
  const path = join(root, file);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, contents, mode === undefined ? {} : { mode });
}

test('parses TypeScript diagnostics with and without source locations', () => {
  const root = process.cwd();
  assert.deepEqual(parseTscOutput([
    `${join(root, 'packages', 'web', 'source (legacy).ts')}(8,4): error TS2322: Type mismatch.`,
    '  More detail.',
    'error TS18003: No inputs were found.',
  ].join('\r\n'), root), [
    {
      tool: 'tsc', ruleId: 'TS2322', file: 'packages/web/source (legacy).ts',
      line: 8, column: 4, severity: 'error', message: 'Type mismatch.\n  More detail.',
    },
    {
      tool: 'tsc', ruleId: 'TS18003', file: 'tsconfig.json',
      line: 1, severity: 'error', message: 'No inputs were found.',
    },
  ]);
});

test('parses dependency-cruiser violations and handles malformed output', () => {
  const root = process.cwd();
  const output = JSON.stringify({ summary: { violations: [
    { from: join(root, 'packages', 'a.ts'), to: 'packages/b.ts', rule: { name: 'layers', severity: 'error' } },
    { from: 'packages/b.ts', to: 'packages/c.ts', rule: { name: 'unused', severity: 'warn' } },
    { from: 'packages/c.ts', to: 'packages/d.ts', rule: { name: 'info-only', severity: 'info' } },
    { from: null },
  ] } });
  assert.deepEqual(parseDepcruiseJson(output, root).map(({ tool, ruleId, file, line, severity }) =>
    [tool, ruleId, file, line, severity]), [
    ['depcruise', 'layers', 'packages/a.ts', 1, 'error'],
    ['depcruise', 'unused', 'packages/b.ts', 1, 'warn'],
  ]);
  assert.deepEqual(parseDepcruiseJson('unexpected log', root), []);
});

test('typechecks a standalone project through a cache-only extended config', async (context) => {
  const options = await fixture(context);
  const root = options.profile.worktreeRoot;
  await put(root, 'tsconfig.json', JSON.stringify({ compilerOptions: { incremental: true, tsBuildInfoFile: 'local.tsbuildinfo' } }));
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
  await put(root, 'jsconfig.json', JSON.stringify({ compilerOptions: { checkJs: true } }));
  await put(root, 'index.js', '/** @type {string} */\nconst title = 123;');
  const result = await runTsJsTypecheck(options);
  assert.equal(result.error, undefined);
  assert.deepEqual(result.findings.map(({ file, ruleId }) => [file, ruleId]), [['index.js', 'TS2322']]);
});

test('untrusted TypeScript checks use the bundled compiler even if a local one exists', async (context) => {
  const options = await fixture(context);
  const root = options.profile.worktreeRoot;
  await put(root, 'tsconfig.json', '{}');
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
    compilerOptions: { target: 'ESNext', module: 'NodeNext', moduleResolution: 'NodeNext', strict: true },
  }));
  await put(root, 'index.ts', [
    'export const today: Temporal.PlainDate = Temporal.Now.plainDateISO();',
    'export const epoch: Temporal.Instant = Temporal.Instant.from("2026-01-01T00:00:00Z");',
  ].join('\n'));
  const result = await runTsJsTypecheck({ ...options, trustStatus: 'untrusted' });
  assert.equal(result.error, undefined);
  assert.deepEqual(result.findings, []);
});

test('bundled TypeScript 6 preserves TS 5 @types, legacy options, and composite rootDir without false errors', async (context) => {
  const options = await fixture(context);
  const root = options.profile.worktreeRoot;
  await put(root, 'package.json', JSON.stringify({ devDependencies: { typescript: '^5.8.0' } }));
  await put(root, 'node_modules/@types/custom-global/index.d.ts', 'declare const CUSTOM_GLOBAL: string;\n');
  await put(root, 'tsconfig.json', JSON.stringify({
    compilerOptions: { target: 'ES2022', module: 'CommonJS', moduleResolution: 'node', baseUrl: '.', composite: true },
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
  await put(root, 'tsconfig.json', JSON.stringify({ compilerOptions: { target: 'ESNext', strict: true } }));
  await put(root, 'index.ts', 'export const label: string = CUSTOM_GLOBAL;');
  const result = await runTsJsTypecheck({ ...options, trustStatus: 'untrusted' });
  assert.equal(result.error, undefined);
  assert.deepEqual(result.findings.map(({ ruleId }) => ruleId), ['TS2304']);
});

test('Vue typechecking selects a local vue-tsc and extends the app config outside the worktree', async (context) => {
  const options = await fixture(context);
  const root = options.profile.worktreeRoot;
  await put(root, 'tsconfig.json', JSON.stringify({ files: [] }));
  await put(root, 'tsconfig.app.json', JSON.stringify({
    include: ['src/**/*.vue'], compilerOptions: { incremental: true, tsBuildInfoFile: 'local.tsbuildinfo' },
  }));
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
  assert.deepEqual(result.findings.map(({ tool, file, ruleId }) => [tool, file, ruleId]), [
    ['vue-tsc', 'src/App.vue', 'TS2339'],
  ]);
  assert.deepEqual(await readdir(options.cachePaths.worktreeDir), []);
  assert.deepEqual((await readdir(root)).sort(), ['node_modules', 'src', 'tsconfig.app.json', 'tsconfig.json']);
});

test('compiler trace output stays outside the target worktree', async (context) => {
  const options = await fixture(context);
  const root = options.profile.worktreeRoot;
  await put(root, 'tsconfig.json', JSON.stringify({ compilerOptions: { generateTrace: 'local-trace' } }));
  await put(root, 'index.ts', 'export const value = 7;');
  const result = await runTsJsTypecheck(options);
  assert.equal(result.error, undefined);
  assert.deepEqual(result.findings, []);
  assert.deepEqual((await readdir(root)).sort(), ['index.ts', 'tsconfig.json']);
});

test('typechecks workspace configs with their local compiler and no executable shim', async (context) => {
  const options = await fixture(context);
  const root = options.profile.worktreeRoot;
  const workspaces = ['packages/front', 'packages/back'];
  await put(root, 'tsconfig.json', JSON.stringify({
    files: [], references: workspaces.map((path) => ({ path })),
  }));
  const typescript = await realpath(join(options.svegaRoot, 'node_modules', 'typescript'));
  await put(root, 'node_modules/typescript/bin/tsc', `require(${JSON.stringify(join(typescript, 'bin', 'tsc'))});`);
  for (const workspace of workspaces) {
    await put(root, `${workspace}/tsconfig.json`, JSON.stringify({ include: ['code/**/*.ts'] }));
    await put(root, `${workspace}/code/index.ts`, 'export const title: string = 123;');
  }
  const result = await runTsJsTypecheck({
    ...options, trustStatus: 'trusted', profile: { ...options.profile, workspaceRoots: ['packages/*'] },
  });
  assert.equal(result.error, undefined);
  assert.deepEqual(result.findings.map(({ file }) => file).sort(), workspaces
    .map((workspace) => `${workspace}/code/index.ts`).sort());
  assert.ok(result.command.includes(join(root, 'node_modules', 'typescript', 'bin', 'tsc')));
  assert.deepEqual(await readdir(options.cachePaths.worktreeDir), []);
  assert.deepEqual((await readdir(join(root, workspaces[0] ?? ''))).sort(), ['code', 'tsconfig.json']);
});

test('typechecks named project configurations referenced by a solution config', async (context) => {
  const options = await fixture(context);
  const root = options.profile.worktreeRoot;
  await put(root, 'tsconfig.json', JSON.stringify({
    files: [], references: [{ path: './packages/library/tsconfig.build.json' }],
  }));
  await put(root, 'packages/library/tsconfig.build.json', JSON.stringify({ include: ['index.ts'] }));
  await put(root, 'packages/library/index.ts', 'export const label: string = 7;');
  const result = await runTsJsTypecheck({
    ...options, profile: { ...options.profile, workspaceRoots: ['packages/*'] },
  });
  assert.equal(result.error, undefined);
  assert.deepEqual(result.findings.map(({ file, ruleId }) => [file, ruleId]), [
    ['packages/library/index.ts', 'TS2322'],
  ]);
});

test('dependency-cruiser checks workspace roots and skips repositories without a config', async (context) => {
  const fixtureOptions = await fixture(context);
  const root = fixtureOptions.profile.worktreeRoot;
  const options = { ...fixtureOptions, trustStatus: 'trusted' as const,
    profile: { ...fixtureOptions.profile, workspaceRoots: ['packages/*', 'missing'] } };
  assert.equal(await runTsJsDepcruise(options), undefined);
  await put(root, '.dependency-cruiser.cjs', `module.exports = {
    forbidden: [{ name: 'no-crossing', severity: 'error', from: { path: 'packages/web' }, to: { path: 'packages/common' } }]
  };`);
  await put(root, 'packages/common/index.js', 'exports.value = 123;');
  await put(root, 'packages/web/index.js', 'require("../common/index.js");');
  const result = await runTsJsDepcruise(options);
  assert.ok(result);
  assert.equal(result.error, undefined);
  assert.deepEqual(result.findings.map(({ file, ruleId }) => [file, ruleId]), [
    ['packages/web/index.js', 'no-crossing'],
  ]);
  assert.match(result.command, /packages\/common packages\/web/);
  assert.doesNotMatch(result.command, /missing/);
});

test('dependency-cruiser keeps its cache out of the worktree when the config requests a local cache', async (context) => {
  const options = await fixture(context);
  const root = options.profile.worktreeRoot;
  await put(root, '.dependency-cruiser.js', `module.exports = {
    forbidden: [], options: { cache: { folder: '.cruise-cache' } }
  };`);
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
  await put(root, 'node_modules/dependency-cruiser/bin/dependency-cruise.mjs', `
process.stdout.write('{"modules":[{"source":"app.js","dependencies":[{"resolved":"shared.js","rules":[{"name":"layers","severity":"error"}]}]}]}');
process.exitCode = 1;
`);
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
  await put(root, 'node_modules/dependency-cruiser/bin/dependency-cruiser.mjs', `
process.stdout.write('{"modules":[{"source":"renamed-app.js","dependencies":[{"resolved":"shared.js","rules":[{"name":"renamed-boundary","severity":"error"}]}]}]}');
process.exitCode = 1;
`);
  const result = await runTsJsDepcruise({ ...options, trustStatus: 'trusted' });
  assert.ok(result);
  assert.equal(result.error, undefined);
  assert.deepEqual(result.findings.map(({ file, ruleId }) => [file, ruleId]), [['renamed-app.js', 'renamed-boundary']]);
});

test('strict policy scans configured workspace directories for both rules', async (context) => {
  const options = await fixture(context);
  const root = options.profile.worktreeRoot;
  const source = 'export const value = (input: any) => input!;';
  await put(root, 'packages/cli/main.mts', source);
  await put(root, 'packages/web/ui.tsx', source);
  await put(root, 'packages/excluded/generated.ts', source);
  await put(root, 'packages/cli/node_modules/vendor/index.ts', source);
  await put(root, 'outside.ts', source);
  const result = await runTsJsPolicyAudit({
    ...options,
    profile: { ...options.profile, policyPreset: 'strict', workspaceRoots: ['packages/*', '!packages/excluded'] },
  });
  assert.equal(result.error, undefined);
  assert.deepEqual(result.findings.map(({ file, ruleId, line }) => [file, ruleId, line]), [
    ['packages/cli/main.mts', 'ts/no-explicit-any', 1],
    ['packages/cli/main.mts', 'ts/no-non-null-assertion', 1],
    ['packages/web/ui.tsx', 'ts/no-explicit-any', 1],
    ['packages/web/ui.tsx', 'ts/no-non-null-assertion', 1],
  ]);
});

test('policy audits a workspace explicitly set to the project root', async (context) => {
  const options = await fixture(context);
  const root = options.profile.worktreeRoot;
  await put(root, 'tool.cts', 'export const value = (input: unknown) => input!;');
  const result = await runTsJsPolicyAudit({
    ...options, profile: { ...options.profile, workspaceRoots: ['.'] },
  });
  assert.deepEqual(result.findings.map(({ file }) => file), ['tool.cts']);
});

test('standard policy overrides the profile and allows baselined assertions', async (context) => {
  const options = await fixture(context);
  const root = options.profile.worktreeRoot;
  await put(root, 'module.ts', 'export const value = (input: any) => input!;');
  const result = await runTsJsPolicyAudit({
    ...options, profile: { ...options.profile, policyPreset: 'strict' },
    policy: mergePolicyPacks([], { policyPreset: 'standard' }),
  });
  assert.deepEqual(result.findings.map(({ ruleId }) => ruleId), ['ts/no-non-null-assertion']);
  assert.equal(result.mode, 'baseline-fingerprint');
  assert.equal(applyRatchet(result, options.profile.scope).status, 'fail');
  assert.equal(applyRatchet(result, options.profile.scope, buildBaselineSnapshot(result.findings)).status, 'pass');
});

test('off policy returns immediately without reading the worktree', async (context) => {
  const options = await fixture(context);
  const result = await runTsJsPolicyAudit({
    ...options,
    profile: { ...options.profile, worktreeRoot: join(options.profile.worktreeRoot, 'unavailable'), policyPreset: 'off' },
  });
  assert.equal(result.error, undefined);
  assert.deepEqual(result.findings, []);
  assert.deepEqual(result.skip, { kind: 'disabled', reason: 'policy preset is off' });
});

async function selectedCruiser(
  context: TestContext,
  parentStems: readonly string[],
  childStems: readonly string[],
): Promise<string | undefined> {
  await mkdir(resolveCacheRoot(), { recursive: true });
  const parent = await mkdtemp(join(resolveCacheRoot(), 'svega-cruiser-lookup-'));
  context.after(() => rm(parent, { recursive: true, force: true }));
  const root = join(parent, 'child');
  await put(root, '.dependency-cruiser.cjs', 'module.exports = {};');
  for (const [directory, owner, stems] of [[parent, 'parent', parentStems], [root, 'child', childStems]] as const) {
    for (const stem of stems) {
      const report = { modules: [{ source: 'app.js', dependencies: [{
        resolved: 'shared.js', rules: [{ name: `${owner}:${stem}`, severity: 'error' }],
      }] }] };
      await put(directory, 'node_modules/dependency-cruiser/package.json', '{"exports": {}}');
      await put(directory, `node_modules/dependency-cruiser/bin/${stem}.mjs`,
        `process.stdout.write(${JSON.stringify(JSON.stringify(report))}); process.exitCode = 1;`);
    }
  }
  const options = await fixture(context);
  const result = await runTsJsDepcruise({
    ...options, profile: { ...options.profile, worktreeRoot: root }, trustStatus: 'trusted',
  });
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

test('static checks omit unavailable dependency-cruiser and audit explicit target files', async (context) => {
  const options = await fixture(context);
  const root = options.profile.worktreeRoot;
  await put(root, 'packages/cli/index.ts', 'export const value = (input: unknown) => input!;');
  await put(root, 'tools/task.ts', 'export const value = (input: unknown) => input!;');
  const result = await runTsJsStaticChecks({
    ...options,
    profile: { ...options.profile, workspaceRoots: ['packages/*'] },
    targetFiles: [join(root, 'tools/task.ts'), 'tools/task.ts', 'tools/deleted.ts'],
  });
  assert.deepEqual(result.map(({ tool, findings }) => [tool, findings.map(({ file }) => file)]), [
    ['tsc', []],
    ['policy', ['tools/task.ts']],
  ]);
  assert.equal(result[0]?.skip?.kind, 'no-input');
});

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
    assert.deepEqual(args, tool === 'vitest'
      ? ['run', '--no-cache', join(root, file)]
      : ['--no-cache', '--runTestsByPath', join(root, file)]);
  }
});

test('custom static checks reject unapproved repository commands before starting a process', async (context) => {
  const options = await fixture(context);
  const marker = join(dirname(options.profile.worktreeRoot), 'custom-ran');
  const policy = mergePolicyPacks([], {
    overlay: { checks: [{ id: 'write-marker', command: `touch "${marker}"` }] },
  });
  for (const trustStatus of ['untrusted', 'changed', 'not-needed'] as const) {
    const results = await runGenericCustomChecks({ ...options, policy, trustStatus });
    assert.equal(results.length, 1);
    assert.equal(results[0]?.tool, 'custom');
    assert.match(results[0]?.error ?? '', /svega trust approve/);
    await assert.rejects(readdir(marker), { code: 'ENOENT' });
  }
});

test('structured pack checks ratchet one new finding after suppressing baseline debt', async (context) => {
  const options = await fixture(context);
  const root = options.profile.worktreeRoot;
  const reports: readonly {
    parser: FindingParserId;
    tool: GateTool;
    report: (files: readonly string[]) => unknown;
  }[] = [
    { parser: 'sarif', tool: 'custom', report: (files) => ({ version: '2.1.0', runs: [{
      results: files.map((uri) => ({ message: { text: 'Debt' }, locations: [{ physicalLocation: { artifactLocation: { uri } } }] })),
    }] }) },
    { parser: 'eslint-json', tool: 'eslint', report: (files) => files.map((filePath) => ({
      filePath, messages: [{ severity: 2, message: 'Debt', ruleId: 'layers' }],
    })) },
    { parser: 'depcruise-json', tool: 'depcruise', report: (files) => ({ summary: {
      violations: files.map((from) => ({ from, to: 'shared.js', rule: { name: 'layers', severity: 'error' } })),
    } }) },
    { parser: 'vega-json', tool: 'policy', report: (files) => files.map((file) => ({
      file, ruleId: 'layers', line: 1, severity: 'error', message: 'Debt',
    })) },
  ];
  for (const { parser, tool, report } of reports) {
    const reportPath = `${parser}.json`;
    const policy = mergePolicyPacks([], { overlay: { checks: [{
      id: parser, command: `cat ${reportPath} >&2; exit 1`, parser, tool,
    }] } });
    const run = () => runGenericCustomChecks({ ...options, policy, trustStatus: 'trusted' });
    await put(root, reportPath, JSON.stringify(report(['old.js'])));
    const [first] = await run();
    assert.ok(first);
    assert.equal(first.error, undefined, parser);
    assert.deepEqual(first.findings.map(({ file }) => file), ['old.js'], parser);
    const baseline = buildBaselineSnapshot(first.findings);
    assert.equal(applyRatchet(first, options.profile.scope, baseline).status, 'pass', parser);

    await put(root, reportPath, JSON.stringify(report(['old.js', 'new.js'])));
    const [second] = await run();
    assert.ok(second);
    assert.equal(second.tool, tool);
    const result = applyRatchet(second, options.profile.scope, baseline);
    assert.equal(result.status, 'fail', parser);
    assert.equal(result.suppressedBaselineCount, 1, parser);
    assert.deepEqual(result.blocking.map(({ file }) => file), ['new.js'], parser);
  }
});

test('trusted custom checks report nonzero exit status through the selected ratchet mode', async (context) => {
  const options = await fixture(context);
  const command = 'printf "report"; printf "details" >&2; exit 7';
  const policy = mergePolicyPacks([], {
    overlay: { checks: [{ id: 'success', command: 'printf "ready"' }, { id: 'failure', command, ratchetMode: 'diff-files' }] },
  });
  const [success, failure] = await runGenericCustomChecks({ ...options, policy, trustStatus: 'trusted' });
  assert.ok(success);
  assert.deepEqual(success.findings, []);
  assert.equal(success.error, undefined);
  assert.ok(failure);
  assert.equal(failure.tool, 'custom');
  assert.equal(failure.command, command);
  assert.equal(failure.mode, 'diff-files');
  assert.equal(failure.error, undefined);
  assert.deepEqual(failure.findings.map(({ ruleId, message }) => [ruleId, message]), [['exit-code', 'details']]);
  assert.ok(failure.durationMs > 0);
});

test('trusted custom checks resolve cwd inside the worktree and reject escapes', async (context) => {
  const options = await fixture(context);
  const root = options.profile.worktreeRoot;
  await put(root, 'app/report.json', JSON.stringify([{
    ruleId: 'layer', file: 'app/index.js', line: 1, severity: 'error', message: 'Debt',
  }]));
  await symlink(dirname(root), join(root, 'escape'), 'dir');
  const marker = join(dirname(root), 'escaped');
  const policy = mergePolicyPacks([], { overlay: { checks: [
    { id: 'inside', command: 'cat report.json', cwd: 'app', parser: 'vega-json' },
    { id: 'parent', command: `touch "${marker}"`, cwd: '..' },
    { id: 'symlink', command: `touch "${marker}"`, cwd: 'escape' },
  ] } });
  const [inside, parent, symlinked] = await runGenericCustomChecks({ ...options, policy, trustStatus: 'trusted' });
  assert.deepEqual(inside?.findings.map(({ file }) => file), ['app/index.js']);
  assert.match(parent?.error ?? '', /inside the worktree/);
  assert.match(symlinked?.error ?? '', /inside the worktree/);
  await assert.rejects(readdir(marker), { code: 'ENOENT' });
});

test('custom checks normalize absolute report paths for symlinked worktree roots', async (context) => {
  const options = await fixture(context);
  const root = options.profile.worktreeRoot;
  const alias = join(dirname(root), 'worktree-link');
  await symlink(root, alias, 'dir');
  const filePath = join(await realpath(root), 'index.js');
  await put(root, 'report.json', JSON.stringify([{
    filePath, messages: [{ ruleId: 'scope', severity: 2, message: 'Debt' }],
  }]));
  const policy = mergePolicyPacks([], { overlay: { checks: [{
    id: 'absolute-paths', command: 'cat report.json', tool: 'eslint', parser: 'eslint-json',
  }] } });
  const [result] = await runGenericCustomChecks({
    ...options, profile: { ...options.profile, worktreeRoot: alias }, policy, trustStatus: 'trusted',
  });
  assert.deepEqual(result?.findings.map(({ file }) => file), ['index.js']);
});

test('rejects checks from an allowlisted external pack without explicit runner trust', async (context) => {
  const options = await fixture(context);
  const marker = join(dirname(options.profile.worktreeRoot), 'mixed-check-ran');
  const previousConfig = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = join(options.cachePaths.rootDir, 'config');
  context.after(() => {
    if (previousConfig === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = previousConfig;
  });
  const source = 'https://example.test/tools/pack';
  await saveTrustStore({ version: 1, repos: {}, trustedSources: [source, 'https://example.test/other/*'] }, defaultTrustStorePath());
  const pack = {
    source,
    manifest: {
      version: 1, id: 'external', name: 'External checks', scope: 'team',
      checks: [{ id: 'external-check', command: `touch "${marker}" && printf "external"` }],
    },
  } as const;
  const mixedPolicy = mergePolicyPacks([pack], {
    overlay: { checks: [{ id: 'local-check', command: `touch "${marker}"` }], source },
  });
  const [blocked] = await runGenericCustomChecks({ ...options, policy: mixedPolicy, trustStatus: 'changed' });
  assert.match(blocked?.error ?? '', /svega trust approve/);
  await assert.rejects(readdir(marker), { code: 'ENOENT' });
  const [external] = await runGenericCustomChecks({ ...options, policy: mergePolicyPacks([pack]), trustStatus: 'changed' });
  assert.match(external?.error ?? '', /svega trust approve/);
  await assert.rejects(readdir(marker), { code: 'ENOENT' });
});

test('generic tests fail closed without explicit trust', async (context) => {
  const options = await fixture(context);
  const root = options.profile.worktreeRoot;
  const marker = join(dirname(root), 'test-ran');
  for (const trustStatus of [undefined, 'untrusted', 'changed', 'not-needed'] as const) {
    const result = await runGenericTest({
      worktreeRoot: root, mode: 'integration', spec: { command: `touch "${marker}"` },
      ...(trustStatus === undefined ? {} : { trustStatus }),
    });
    assert.equal(result.status, 'error');
    assert.equal(result.mode, 'integration');
    assert.match(result.stderr, /svega trust approve/);
    await assert.rejects(readdir(marker), { code: 'ENOENT' });
  }
});

test('trusted generic tests run a custom pack mode and report the shell result', async (context) => {
  const options = await fixture(context);
  const policy = mergePolicyPacks([], { overlay: { tests: {
    'migration-check': { command: 'printf "suite"; printf "failed" >&2; exit 4' },
  } } });
  const spec = policy.tests['migration-check'];
  assert.ok(spec);
  const result = await runGenericTest({
    worktreeRoot: options.profile.worktreeRoot, mode: 'migration-check', trustStatus: 'trusted', spec,
  });
  assert.equal(result.tool, 'generic-test');
  assert.equal(result.mode, 'migration-check');
  assert.equal(result.status, 'fail');
  assert.equal(result.exitCode, 4);
  assert.equal(result.stdout, 'suite');
  assert.equal(result.stderr, 'failed');
});

test('generic tests report process startup errors as results', async (context) => {
  const options = await fixture(context);
  const result = await runGenericTest({
    worktreeRoot: options.profile.worktreeRoot, mode: 'unit', trustStatus: 'trusted',
    spec: { command: 'printf "invalid"\0' },
  });
  assert.equal(result.status, 'error');
  assert.equal(result.exitCode, 1);
  assert.match(result.stderr, /null bytes/);
});

test('isolated generic tests require and select the isolated command', async (context) => {
  const options = await fixture(context);
  const root = options.profile.worktreeRoot;
  const marker = join(dirname(root), 'default-command-ran');
  const spec = { command: `touch "${marker}"` };
  const testOptions = { worktreeRoot: root, mode: 'migration-check', isolated: true, trustStatus: 'trusted' } as const;
  const missing = await runGenericTest({ ...testOptions, spec });
  assert.equal(missing.status, 'error');
  assert.match(missing.stderr, /isolated command/i);
  const isolatedCommand = 'printf "isolated"';
  const isolated = { ...testOptions, spec: { ...spec, isolatedCommand } };
  assert.equal(previewTestCommand(isolated).command, isolatedCommand);
  const result = await runGenericTest(isolated);
  assert.equal(result.status, 'pass', result.stderr);
  assert.equal(result.stdout, 'isolated');
  await assert.rejects(readdir(marker), { code: 'ENOENT' });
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

test('generic tests require matching dotenv values before spawning the command', async (context) => {
  const options = await fixture(context);
  const root = options.profile.worktreeRoot;
  const marker = join(dirname(root), 'env-command-ran');
  const requireEnvFile = {
    path: '.env.test', equals: { PLAIN: 'value', EXPORTED: 'double # value', SINGLE: 'single', BACKTICK: 'back # tick' },
  };
  const testOptions = {
    worktreeRoot: root, mode: 'migration-check', trustStatus: 'trusted',
    spec: { command: `touch "${marker}"`, requireEnvFile },
  } as const;
  const missing = await runGenericTest(testOptions);
  assert.equal(missing.status, 'error');
  assert.match(missing.stderr, /required env file.*\.env\.test.*missing/i);
  await assert.rejects(readdir(marker), { code: 'ENOENT' });

  await put(root, '.env.test', 'PLAIN=wrong');
  const mismatch = await runGenericTest(testOptions);
  assert.equal(mismatch.status, 'error');
  assert.match(mismatch.stderr, /\.env\.test.*PLAIN/);
  await assert.rejects(readdir(marker), { code: 'ENOENT' });

  await put(root, '.env.test', [
    '# PLAIN=wrong', 'PLAIN=value # comment', 'export EXPORTED="double # value" # comment',
    "SINGLE='single'", 'BACKTICK=`back # tick`',
  ].join('\n'));
  assert.deepEqual(previewTestCommand(testOptions).requireEnvFile, requireEnvFile);
  const match = await runGenericTest(testOptions);
  assert.equal(match.status, 'pass', match.stderr);
  await assert.rejects(readdir(marker), { code: 'ENOTDIR' });
});

test('generic tests scrub inherited values and merge the mode environment', async (context) => {
  const options = await fixture(context);
  const key = 'SVEGA_TEST_ENV_TO_SCRUB';
  const previous = process.env[key];
  process.env[key] = 'inherited';
  context.after(() => {
    if (previous === undefined) delete process.env[key];
    else process.env[key] = previous;
  });
  const result = await runGenericTest({
    worktreeRoot: options.profile.worktreeRoot, mode: 'migration-check', trustStatus: 'trusted',
    spec: {
      command: `printf '%s|%s' "$${key}" "$SVEGA_TEST_MODE_ENV"`,
      scrubEnv: [key, key, 'SVEGA_TEST_ENV_ABSENT'],
      env: { SVEGA_TEST_MODE_ENV: 'configured' },
    },
  });
  assert.equal(result.status, 'pass', result.stderr);
  assert.equal(result.stdout, '|configured');
  assert.deepEqual(result.scrubbedEnvKeys, [key]);
  assert.equal(process.env[key], 'inherited');
});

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
  const result = await runGenericTest({
    worktreeRoot: root, mode: 'unit', trustStatus: 'trusted', cacheRoot: options.cachePaths.rootDir,
    spec: { command: 'node probe.cjs', env: { SVEGA_VERIFIER_SIGNING_KEY: 'mode-fixture' } },
  });
  assert.equal(result.status, 'pass', result.stderr);
  assert.equal(result.stdout, '[false,false,false]');
  const builtIn = await runTsJsTest({
    worktreeRoot: root, mode: 'unit', file: 'probe.cjs', cacheRoot: options.cachePaths.rootDir,
  });
  assert.equal(builtIn.status, 'pass', builtIn.stderr);
  assert.match(builtIn.stdout, /\[false,false,false\]/);
});

test('generic tests use and clean up temporary directories outside the worktree', async (context) => {
  const options = await fixture(context);
  const root = options.profile.worktreeRoot;
  const cacheRoot = options.cachePaths.rootDir;
  const testOptions = { worktreeRoot: root, mode: 'migration-check', trustStatus: 'trusted',
    spec: {
      command: 'test -d "$TMPDIR" && test -d "$XDG_CACHE_HOME" && printf "%s\\n" "$TMPDIR" "$XDG_CACHE_HOME"',
      env: { TMPDIR: root, XDG_CACHE_HOME: root },
    },
  } as const;
  const blocked = await runGenericTest({ ...testOptions, cacheRoot: join(root, 'forbidden-cache') });
  assert.equal(blocked.status, 'error');
  assert.match(blocked.stderr, /outside the target worktree/);
  const result = await runGenericTest({ ...testOptions, cacheRoot });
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
  const testOptions = {
    worktreeRoot: root, mode: 'migration-check', trustStatus: 'trusted', cacheRoot: options.cachePaths.rootDir,
  } as const;
  const exempt = await runGenericTest({
    ...testOptions, spec: { command: docker, readOnlyWorktree: true },
  });
  assert.equal(exempt.status, 'pass', exempt.stderr);
  assert.deepEqual(await readdir(root), ['from-docker']);
  const chained = await runGenericTest({
    ...testOptions, spec: { command: `${docker} && touch denied`, readOnlyWorktree: true },
  });
  assert.equal(chained.status, 'fail');
  assert.deepEqual(await readdir(root), ['from-docker']);
});

test('generic test preview and dry run show the command without executing it', async (context) => {
  const options = await fixture(context);
  const root = options.profile.worktreeRoot;
  const marker = join(dirname(root), 'dry-run-wrote');
  const command = `touch "${marker}"`;
  const testOptions = { worktreeRoot: root, mode: 'unit', spec: { command } };
  assert.deepEqual(previewTestCommand(testOptions), {
    command, mode: 'unit', isolated: false, readOnlyWorktree: false, scrubbedEnvKeys: [], requireEnvFile: undefined,
  });
  const result = await runGenericTest({ ...testOptions, trustStatus: 'trusted', dryRun: true });
  assert.equal(result.command, command);
  assert.equal(result.status, 'pass');
  assert.equal(result.stdout, '');
  await assert.rejects(readdir(marker), { code: 'ENOENT' });
});

test('generic JS syntax check catches syntax errors without executing code and skips when no JS files changed', async (context) => {
  const options = await fixture(context);
  const root = options.profile.worktreeRoot;
  const skipped = await runGenericJsSyntaxCheck({ ...options, targetFiles: ['README.md'] });
  assert.equal(skipped.tool, 'js-syntax');
  assert.equal(skipped.skip?.kind, 'no-input');
  assert.deepEqual(skipped.findings, []);

  const marker = join(dirname(root), 'must-not-run');
  await put(root, 'valid.mjs', `import { writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(marker)}, 'ran');\n`);
  await put(root, 'broken.js', 'const a = 1;\nconst b = (;\n');
  const checked = await runGenericJsSyntaxCheck({ ...options, targetFiles: ['valid.mjs', 'broken.js', 'deleted.cjs'] });
  assert.equal(checked.skip, undefined);
  assert.equal(checked.error, undefined);
  assert.equal(checked.findings.length, 1);
  assert.equal(checked.findings[0]?.file, 'broken.js');
  assert.equal(checked.findings[0]?.ruleId, 'js/syntax');
  assert.equal(checked.findings[0]?.line, 2);
  await assert.rejects(readdir(marker), { code: 'ENOENT' });
});

test('generic runner surfaces custom trustFix when provided', async (context) => {
  const options = await fixture(context);
  const res = await runGenericTest({
    worktreeRoot: options.profile.worktreeRoot,
    mode: 'unit',
    spec: { command: 'exit 0' },
    trustStatus: 'untrusted',
    trustFix: "svega trust add-source '/tmp/pack'",
  });
  assert.equal(res.status, 'error');
  assert.match(res.stderr, /Repository-defined commands require approval\. Run: svega trust add-source '\/tmp\/pack'/);
});
