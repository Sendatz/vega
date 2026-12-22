import assert from 'node:assert/strict';
import { readdir, readFile, realpath, symlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { mergePolicyPacks } from '../core/policy-pack.js';
import { applyRatchet, buildBaselineSnapshot } from '../core/ratchet.js';
import type { FindingParserId, GateTool } from '../types.js';
import { previewTestCommand, runGenericCustomChecks, runGenericTest, type GenericCommandExecutor } from './generic.js';
import { fixture, put } from './code-runners.test.fixture.js';

function advanceClockTick(): void {
  const t0 = performance.now();
  while (performance.now() - t0 <= 0) {
    // ensure monotonic durationMs > 0 without real timers
  }
}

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
    if (args[1] === command) return { exitCode: 7, stdout: 'report', stderr: 'details' };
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
    if (args[1] === 'cat report.json') {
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
    if (args[1] === 'printf "isolated"') return { exitCode: 0, stdout: 'isolated', stderr: '' };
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
