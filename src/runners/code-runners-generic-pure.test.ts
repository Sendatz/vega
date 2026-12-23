import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { delimiter, dirname, isAbsolute, join, relative } from 'node:path';
import { test, type TestContext } from 'node:test';
import { resolveCacheRoot } from '../core/cache.js';
import { mergePolicyPacks } from '../core/policy-pack.js';
import { applyRatchet, buildBaselineSnapshot } from '../core/ratchet.js';
import { ambientEnv } from '../core/signing-env.js';
import type { FindingParserId, GateTool } from '../types.js';
import { previewTestCommand, runGenericCustomChecks, runGenericTest, type GenericCommandExecutor } from './generic.js';
import { fixture, put } from './code-runners.test.fixture.js';
import { runTsJsDepcruise, runTsJsTest, runTsJsTypecheck } from './ts-js.js';

function advanceClockTick(): void {
  const t0 = performance.now();
  while (performance.now() - t0 <= 0) {
    // ensure monotonic durationMs > 0 without real timers
  }
}

const shellText = (args: readonly string[]) => args.at(-2) === '/c' ? args.at(-1)?.replace(/^"([\s\S]*)"$/, '$1') ?? '' : args[1];

test('structured pack checks ratchet one new finding after suppressing baseline debt', async (context) => {
  const options = await fixture(context);
  const root = options.profile.worktreeRoot;
  const reports: readonly { parser: FindingParserId; tool: GateTool; report: (files: readonly string[]) => unknown }[] = [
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
    const executor: GenericCommandExecutor = async (_cmd, _args, { cwd }) => ({
      exitCode: 1, stdout: '', stderr: await readFile(join(cwd, reportPath), 'utf8'),
    });
    const run = () => runGenericCustomChecks({ ...options, policy, trustStatus: 'trusted', executor });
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
  const executor: GenericCommandExecutor = async (_cmd, args) => {
    advanceClockTick();
    if (shellText(args) === command) return { exitCode: 7, stdout: 'report', stderr: 'details' };
    return { exitCode: 0, stdout: 'ready', stderr: '' };
  };
  const [success, failure] = await runGenericCustomChecks({ ...options, policy, trustStatus: 'trusted', executor });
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
  await put(root, 'app/report.json', JSON.stringify([{ ruleId: 'layer', file: 'app/index.js', line: 1, severity: 'error', message: 'Debt' }]));
  await symlink(dirname(root), join(root, 'escape'), 'dir');
  const marker = join(dirname(root), 'escaped');
  const policy = mergePolicyPacks([], { overlay: { checks: [
    { id: 'inside', command: 'cat report.json', cwd: 'app', parser: 'vega-json' },
    { id: 'parent', command: `touch "${marker}"`, cwd: '..' },
    { id: 'symlink', command: `touch "${marker}"`, cwd: 'escape' },
  ] } });
  const executor: GenericCommandExecutor = async (_cmd, args, { cwd }) => {
    if (shellText(args) === 'cat report.json') {
      return { exitCode: 0, stdout: await readFile(join(cwd, 'report.json'), 'utf8'), stderr: '' };
    }
    await writeFile(marker, '');
    return { exitCode: 0, stdout: '', stderr: '' };
  };
  const [inside, parent, symlinked] = await runGenericCustomChecks({ ...options, policy, trustStatus: 'trusted', executor });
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
  await put(root, 'report.json', JSON.stringify([{ filePath, messages: [{ ruleId: 'scope', severity: 2, message: 'Debt' }] }]));
  const policy = mergePolicyPacks([], { overlay: { checks: [{ id: 'absolute-paths', command: 'cat report.json', tool: 'eslint', parser: 'eslint-json' }] } });
  const executor: GenericCommandExecutor = async (_cmd, _args, { cwd }) => ({
    exitCode: 0, stdout: await readFile(join(cwd, 'report.json'), 'utf8'), stderr: '',
  });
  const [result] = await runGenericCustomChecks({
    ...options, profile: { ...options.profile, worktreeRoot: alias }, policy, trustStatus: 'trusted', executor,
  });
  assert.deepEqual(result?.findings.map(({ file }) => file), ['index.js']);
});

test('trusted generic tests run a custom pack mode and report the shell result', async (context) => {
  const options = await fixture(context);
  const policy = mergePolicyPacks([], { overlay: { tests: {
    'migration-check': { command: 'printf "suite"; printf "failed" >&2; exit 4' },
  } } });
  const spec = policy.tests['migration-check'];
  assert.ok(spec);
  const executor: GenericCommandExecutor = async () => ({ exitCode: 4, stdout: 'suite', stderr: 'failed' });
  const result = await runGenericTest({
    worktreeRoot: options.profile.worktreeRoot, mode: 'migration-check', trustStatus: 'trusted', spec, executor,
  });
  assert.equal(result.tool, 'generic-test');
  assert.equal(result.mode, 'migration-check');
  assert.equal(result.status, 'fail');
  assert.equal(result.exitCode, 4);
  assert.equal(result.stdout, 'suite');
  assert.equal(result.stderr, 'failed');
});

test('isolated generic tests require and select the isolated command', async (context) => {
  const options = await fixture(context);
  const root = options.profile.worktreeRoot;
  const marker = join(dirname(root), 'default-command-ran');
  const spec = { command: `touch "${marker}"` };
  const executor: GenericCommandExecutor = async (_cmd, args) => {
    if (shellText(args) === 'printf "isolated"') return { exitCode: 0, stdout: 'isolated', stderr: '' };
    await writeFile(marker, '');
    return { exitCode: 0, stdout: '', stderr: '' };
  };
  const testOptions = { worktreeRoot: root, mode: 'migration-check', isolated: true, trustStatus: 'trusted' } as const;
  const missing = await runGenericTest({ ...testOptions, spec, executor });
  assert.equal(missing.status, 'error');
  assert.match(missing.stderr, /isolated command/i);
  const isolatedCommand = 'printf "isolated"';
  const isolated = { ...testOptions, spec: { ...spec, isolatedCommand } };
  assert.equal(previewTestCommand(isolated).command, isolatedCommand);
  const result = await runGenericTest({ ...isolated, executor });
  assert.equal(result.status, 'pass', result.stderr);
  assert.equal(result.stdout, 'isolated');
  await assert.rejects(readdir(marker), { code: 'ENOENT' });
});

test('generic tests require matching dotenv values before spawning the command', async (context) => {
  const options = await fixture(context);
  const root = options.profile.worktreeRoot;
  const marker = join(dirname(root), 'env-command-ran');
  const requireEnvFile = {
    path: '.env.test', equals: { PLAIN: 'value', EXPORTED: 'double # value', SINGLE: 'single', BACKTICK: 'back # tick' },
  };
  const executor: GenericCommandExecutor = async () => {
    await writeFile(marker, '');
    return { exitCode: 0, stdout: '', stderr: '' };
  };
  const testOptions = {
    worktreeRoot: root, mode: 'migration-check', trustStatus: 'trusted',
    spec: { command: `touch "${marker}"`, requireEnvFile }, executor,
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
  const executor: GenericCommandExecutor = async (_cmd, _args, { env }) => ({
    exitCode: 0, stdout: `${env[key] ?? ''}|${env.SVEGA_TEST_MODE_ENV ?? ''}`, stderr: '',
  });
  const result = await runGenericTest({
    worktreeRoot: options.profile.worktreeRoot, mode: 'migration-check', trustStatus: 'trusted', executor,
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

test('dispatches tests through the selected package manager with isolated environment directories', async (context) => {
  const options = await fixture(context);
  const { rootDir } = options.cachePaths;
  const root = options.profile.worktreeRoot;
  await put(root, 'package.json', JSON.stringify({ scripts: { test: 'fixture' } }));
  await put(root, 'pnpm-lock.yaml', '');
  const binDir = join(rootDir, 'bin & tools');
  await mkdir(binDir, { recursive: true });
  const cachePrefix = join(await realpath(rootDir), 'test-');
  const baseEnv = ambientEnv();
  const runEnv: NodeJS.ProcessEnv = {
    ...baseEnv,
    PATH: [binDir, baseEnv.PATH].filter((part): part is string => part !== undefined && part !== '').join(delimiter),
  };
  const scratchPaths = new Set<string>();
  for (const manager of ['pnpm', 'yarn', 'bun', 'npm'] as const) {
    if (process.platform === 'win32') {
      await put(binDir, `${manager}.cmd`, '@echo off\r\n');
    }
    const executor: GenericCommandExecutor = async (cmd, execArgs, { env }) => {
      const forwardedArgs: string[] = [];
      if (process.platform === 'win32' && env.SVEGA_PACKAGE_MANAGER_ARG_0 !== undefined) {
        for (let idx = 1; ; idx += 1) {
          const arg = env[`SVEGA_PACKAGE_MANAGER_ARG_${idx}`];
          if (arg === undefined) break;
          forwardedArgs.push(arg);
        }
      } else {
        assert.equal(cmd, manager);
        forwardedArgs.push(...execArgs);
      }
      const tmp = env.TMPDIR ?? '';
      const cache = env.XDG_CACHE_HOME ?? '';
      assert.equal(env.TMP, tmp);
      assert.equal(env.TEMP, tmp);
      assert.equal(env.npm_config_cache, cache);
      assert.equal(env.YARN_CACHE_FOLDER, cache);
      assert.equal(env.BUN_INSTALL_CACHE_DIR, cache);
      for (const folder of [tmp, cache]) {
        await writeFile(join(folder, `${manager}.tmp`), '');
      }
      return { exitCode: 0, stdout: JSON.stringify({ args: forwardedArgs, tmp, cache }), stderr: '' };
    };
    const filename = join(root, 'case with spaces & (%) !.test.js');
    const result = await runTsJsTest(
      { worktreeRoot: root, mode: 'unit', packageManager: manager, cacheRoot: rootDir, file: filename },
      runEnv,
      undefined,
      executor,
    );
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
  const nodeExecutor: GenericCommandExecutor = async (cmd, execArgs, { cwd }) => {
    assert.equal(cmd, process.execPath);
    assert.equal(cwd, root);
    assert.equal(execArgs[0], '--test');
    assert.equal(execArgs.at(-1), join(root, file));
    const source = await readFile(join(root, file), 'utf8');
    assert.match(source, /native runner executes/);
    return { exitCode: 0, stdout: 'TAP version 13\nok 1 - native runner executes\n1..1\n', stderr: '' };
  };
  const native = await runTsJsTest(testOptions, undefined, undefined, nodeExecutor);
  assert.equal(native.tool, 'node-test');
  assert.equal(native.status, 'pass', native.stderr);
  assert.match(native.stdout, /native runner executes/);

  for (const tool of ['jest', 'vitest'] as const) {
    const entrypoint = tool === 'jest' ? 'jest/bin/jest.js' : 'vitest/vitest.mjs';
    await put(root, `node_modules/${entrypoint}`, 'process.stdout.write(JSON.stringify(process.argv.slice(2)));');
    const toolExecutor: GenericCommandExecutor = async (cmd, execArgs) => {
      assert.equal(cmd, process.execPath);
      const launched = execArgs[0];
      assert.ok(launched !== undefined);
      assert.equal(await realpath(launched), await realpath(join(root, 'node_modules', entrypoint)));
      return { exitCode: 0, stdout: JSON.stringify(execArgs.slice(1)), stderr: '' };
    };
    const result = await runTsJsTest({ ...testOptions, packageManager: 'pnpm' }, undefined, undefined, toolExecutor);
    assert.equal(result.tool, tool);
    assert.equal(result.status, 'pass', result.stderr);
    const args: unknown = JSON.parse(result.stdout);
    assert.deepEqual(args, tool === 'vitest' ? ['run', '--no-cache', join(root, file)] : ['--no-cache', '--runTestsByPath', join(root, file)]);
  }
});

test('Vue typechecking selects a local vue-tsc and extends the app config outside the worktree', async (context) => {
  const options = await fixture(context);
  const root = options.profile.worktreeRoot;
  await put(root, 'tsconfig.json', JSON.stringify({ files: [] }));
  await put(root, 'tsconfig.app.json', JSON.stringify({ include: ['src/**/*.vue'], compilerOptions: { incremental: true, tsBuildInfoFile: 'local.tsbuildinfo' } }));
  await put(root, 'src/App.vue', '<template>{{ greeting }}</template>');
  await put(root, 'node_modules/vue-tsc/bin/vue-tsc.js', 'module.exports = {};');
  const vue = { ...options, profile: { ...options.profile, stack: 'vue' as const } };
  const blocked = await runTsJsTypecheck({ ...vue, trustStatus: 'untrusted' });
  assert.match(blocked.error ?? '', /vue-tsc.*svega trust approve/);
  assert.deepEqual(blocked.findings, []);
  const executor: GenericCommandExecutor = async (cmd, execArgs, { cwd }) => {
    assert.equal(cmd, process.execPath);
    const launched = execArgs[0];
    assert.ok(launched !== undefined);
    assert.equal(await realpath(launched), await realpath(join(root, 'node_modules/vue-tsc/bin/vue-tsc.js')));
    const projIdx = execArgs.indexOf('--project');
    const project = projIdx >= 0 ? execArgs[projIdx + 1] : undefined;
    assert.ok(project !== undefined);
    const config: {
      extends: string;
      files: string[];
      compilerOptions: { noEmit?: boolean; tsBuildInfoFile?: string };
    } = JSON.parse(await readFile(project, 'utf8'));
    if (
      !isAbsolute(project)
      || !relative(cwd, project).startsWith('..')
      || relative(cwd, config.extends) !== 'tsconfig.app.json'
      || !config.compilerOptions.noEmit
      || !relative(cwd, config.compilerOptions.tsBuildInfoFile ?? '').startsWith('..')
      || !config.files.some((file) => relative(cwd, file) === join('src', 'App.vue'))
    ) {
      return { exitCode: 2, stdout: '', stderr: `Unexpected Vue config: ${JSON.stringify(config)}` };
    }
    return { exitCode: 1, stdout: 'src/App.vue(1,15): error TS2339: Greeting is missing.', stderr: '' };
  };
  const result = await runTsJsTypecheck({ ...vue, trustStatus: 'trusted', executor });
  assert.equal(result.tool, 'vue-tsc');
  assert.equal(result.error, undefined);
  assert.deepEqual(result.findings.map(({ tool, file, ruleId }) => [tool, file, ruleId]), [['vue-tsc', 'src/App.vue', 'TS2339']]);
  assert.deepEqual(await readdir(options.cachePaths.worktreeDir), []);
  assert.deepEqual((await readdir(root)).sort(), ['node_modules', 'src', 'tsconfig.app.json', 'tsconfig.json']);
});

test('dependency-cruiser accepts structured module reports from a local JavaScript entrypoint', async (context) => {
  const options = await fixture(context);
  const root = options.profile.worktreeRoot;
  await put(root, '.dependency-cruiser.cjs', 'module.exports = {};');
  await put(root, 'node_modules/dependency-cruiser/package.json', '{"exports": {}}');
  await put(root, 'node_modules/dependency-cruiser/bin/dependency-cruise.mjs', '{"modules":[{"source":"app.js","dependencies":[{"resolved":"shared.js","rules":[{"name":"layers","severity":"error"}]}]}]}');
  const executor: GenericCommandExecutor = async (cmd, execArgs) => {
    assert.equal(cmd, process.execPath);
    const entry = execArgs[0];
    assert.ok(entry !== undefined);
    return { exitCode: 1, stdout: await readFile(entry, 'utf8'), stderr: '' };
  };
  const result = await runTsJsDepcruise({ ...options, trustStatus: 'trusted', executor });
  assert.ok(result);
  assert.equal(result.error, undefined);
  assert.deepEqual(result.findings.map(({ file, ruleId }) => [file, ruleId]), [['app.js', 'layers']]);
});

test('dependency-cruiser runs a target that only installs the renamed v18 executable', async (context) => {
  const options = await fixture(context);
  const root = options.profile.worktreeRoot;
  await put(root, '.dependency-cruiser.cjs', 'module.exports = {};');
  await put(root, 'node_modules/dependency-cruiser/package.json', '{"exports": {}}');
  await put(root, 'node_modules/dependency-cruiser/bin/dependency-cruiser.mjs', '{"modules":[{"source":"renamed-app.js","dependencies":[{"resolved":"shared.js","rules":[{"name":"renamed-boundary","severity":"error"}]}]}]}');
  const executor: GenericCommandExecutor = async (cmd, execArgs) => {
    assert.equal(cmd, process.execPath);
    const entry = execArgs[0];
    assert.ok(entry !== undefined);
    return { exitCode: 1, stdout: await readFile(entry, 'utf8'), stderr: '' };
  };
  const result = await runTsJsDepcruise({ ...options, trustStatus: 'trusted', executor });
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
      await put(directory, `node_modules/dependency-cruiser/bin/${stem}.mjs`, JSON.stringify(report));
    }
  }
  const options = await fixture(context);
  const executor: GenericCommandExecutor = async (cmd, execArgs) => {
    assert.equal(cmd, process.execPath);
    const entry = execArgs[0];
    assert.ok(entry !== undefined);
    return { exitCode: 1, stdout: await readFile(entry, 'utf8'), stderr: '' };
  };
  const result = await runTsJsDepcruise({ ...options, profile: { ...options.profile, worktreeRoot: root }, trustStatus: 'trusted', executor });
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
