import assert from 'node:assert/strict';
import { linkSync, mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { mergePolicyPacks } from '../core/policy-pack.js';
import type { FixedTestPair } from '../types.js';
import { FixedTestAssertionError, FixedTestError, runFixedTests } from './fixed-tests.js';
import { BASE_SHA, scratch, workspaceDigest as sha256 } from './repro-root.test.fixture.js';
import type { WorkExecResult, WorkExecutor } from './work.js';

type Options = Parameters<typeof runFixedTests>[0];
type Replies = Readonly<Record<keyof FixedTestPair, WorkExecResult>>;

const cases = { existing: ['keeps totals', 'keeps order'], requirement: ['adds filter', 'adds label'] };
const sources = { existing: '// existing\n', requirement: '// requirement\n' };

function tap(names: readonly string[], failed: readonly string[]): string {
  return [
    'TAP version 13',
    ...names.flatMap((name, index) => [
      `# Subtest: ${name}`,
      `${failed.includes(name) ? 'not ok' : 'ok'} ${index + 1} - ${name}`,
      '  ---',
      '  duration_ms: 0.5',
      "  type: 'test'",
      ...(failed.includes(name)
        ? ["  failureType: 'testCodeFailure'", "  code: 'ERR_ASSERTION'", "  name: 'AssertionError'"]
        : []),
      '  ...',
    ]),
    `1..${names.length}`,
    `# tests ${names.length}`,
    '# suites 0',
    `# pass ${names.length - failed.length}`,
    `# fail ${failed.length}`,
    '# cancelled 0',
    '# skipped 0',
    '# todo 0',
    '# duration_ms 4.5',
    '',
  ].join('\n');
}

function reply(names: readonly string[], failed: readonly string[] = [], change: Partial<WorkExecResult> = {}): WorkExecResult {
  return {
    exitCode: failed.length > 0 ? 1 : 0,
    signal: null,
    timedOut: false,
    stdout: Buffer.from(tap(names, failed)),
    stderr: Buffer.alloc(0),
    durationMs: 1,
    ...change,
  };
}

const green: Replies = { existing: reply(cases.existing), requirement: reply(cases.requirement) };
const red: Replies = { ...green, requirement: reply(cases.requirement, ['adds label']) };

async function setup(t: test.TestContext) {
  const dir = realpathSync.native(await scratch(t));
  const checkout = join(dir, 'checkout');
  const held = join(dir, 'held');
  mkdirSync(checkout);
  mkdirSync(held);
  const paths = [join(held, 'existing.cjs'), join(held, 'requirement.cjs')] as const;
  writeFileSync(paths[0], sources.existing);
  writeFileSync(paths[1], sources.requirement);
  const calls: { argv: string[]; cwd: string; env: NodeJS.ProcessEnv }[] = [];
  const run = (replies: Replies = red, change: Partial<Options> = {}, onCall: () => void = () => {}) => {
    calls.length = 0;
    const executor: WorkExecutor = async (command, args, { cwd, env }) => {
      calls.push({ argv: [command, ...args], cwd, env });
      onCall();
      return args.at(-1) === paths[0] ? replies.existing : replies.requirement;
    };
    return runFixedTests({
      paths,
      cwd: checkout,
      env: { NODE_OPTIONS: '--require=./hook.cjs', API_TOKEN: 'private', PATH: 'caller' },
      timeoutMs: 1000,
      scratchRoot: join(dir, 'scratch'),
      baseSha: BASE_SHA,
      isolated: true,
      executor,
      ...change,
    });
  };
  return { dir, checkout, held, paths, calls, run };
}

async function rejects(result: Promise<unknown>, pattern: RegExp): Promise<void> {
  await assert.rejects(result, (error: unknown) => {
    assert.ok(error instanceof FixedTestError);
    assert.match(error.message, pattern);
    return true;
  });
}

test('runFixedTests binds both sources and reports on the base and the head', async (t) => {
  const { checkout, paths, calls, run } = await setup(t);
  const base = await run();
  const commands = paths.map((path) => [
    process.execPath, '--permission', '--allow-fs-read=.', '--test-reporter=tap', path,
  ]);
  assert.deepEqual(calls.map(({ argv }) => argv), commands);
  for (const { cwd, env } of calls) {
    assert.equal(cwd, checkout);
    assert.deepEqual(Object.keys(env).sort(), ['TMPDIR', 'XDG_CACHE_HOME']);
  }
  assert.deepEqual(base.run.fixedTests, {
    existing: {
      path: paths[0], sourceDigest: sha256(sources.existing), names: cases.existing, failed: [], exitCode: 0,
      stdoutDigest: sha256(tap(cases.existing, [])), stderrDigest: sha256(''),
    },
    requirement: {
      path: paths[1], sourceDigest: sha256(sources.requirement), names: cases.requirement, failed: ['adds label'], exitCode: 1,
      stdoutDigest: sha256(tap(cases.requirement, ['adds label'])), stderrDigest: sha256(''),
    },
  });
  const head = await run(green, { recorded: base.run.fixedTests });
  assert.deepEqual(calls.map(({ argv }) => argv), commands);
  const existingReport = tap(cases.existing, []);
  for (const { run: outer, stdout } of [base, head]) {
    assert.deepEqual(outer.command, commands[0]);
    assert.equal(outer.exitCode, 0);
    assert.equal(stdout.toString('utf8'), existingReport);
    assert.equal(outer.stdoutDigest, sha256(existingReport));
  }
  assert.deepEqual(head.run.fixedTests.existing, base.run.fixedTests.existing);
  assert.equal(head.run.fixedTests.requirement.exitCode, 0);
  assert.equal(head.run.fixedTests.requirement.stdoutDigest, sha256(tap(cases.requirement, [])));
  assert.deepEqual(head.run.fixedTests.requirement.failed, []);
});

test('runFixedTests refuses unsafe files before running either script', async (t) => {
  const { dir, checkout, held, paths, calls, run } = await setup(t);
  const file = (path: string, source = '// other\n'): string => {
    writeFileSync(path, source);
    return path;
  };
  const alias = join(dir, 'alias');
  symlinkSync(held, alias, 'junction');
  const linked = join(held, 'linked.cjs');
  linkSync(file(join(held, 'original.cjs')), linked);
  const nested = join(dir, 'repo', 'nested');
  mkdirSync(nested, { recursive: true });
  writeFileSync(join(dir, 'repo', '.git'), 'gitdir: elsewhere\n');
  const refused: readonly (readonly [string, RegExp])[] = [
    ['requirement.cjs', /requirement test must be one absolute/],
    [file(join(held, 'requirement.js')), /absolute, canonical \.cjs/],
    [join(held, '*.cjs'), /without wildcards/],
    [join(held, 'missing.cjs'), /regular file/],
    [held, /absolute, canonical \.cjs/],
    [file(join(held, 'empty.cjs'), ''), /regular file/],
    [file(join(held, 'large.cjs'), ' '.repeat(128 * 1024 + 1)), /regular file/],
    [join(alias, 'requirement.cjs'), /canonical path/],
    [linked, /unlinked regular file/],
    [file(join(nested, 'requirement.cjs')), /outside every Git worktree/],
    [file(join(checkout, 'requirement.cjs')), /outside every Git worktree/],
    [paths[0], /different files/],
    [file(join(held, 'copy.cjs'), sources.existing), /different sources/],
  ];
  for (const [path, pattern] of refused) {
    await rejects(run(red, { paths: [paths[0], path] }), pattern);
    assert.equal(calls.length, 0, path);
  }
  await rejects(run(red, { isolated: false }), /isolated checkout/);
  assert.equal(calls.length, 0);
});

test('runFixedTests guards both commands before running either script', async (t) => {
  const { calls, run } = await setup(t);
  const policy: NonNullable<Options['policy']> = {
    ...mergePolicyPacks([]),
    blockedCommands: [{
      id: 'pack/held', match: 'requirement.cjs', reason: 'Not allowed', suggestedCommand: 'none',
      origin: { packId: 'org', scope: 'org' },
    }],
  };
  await rejects(run(red, { policy }), /requirement test command is blocked \(pack\/held\)/);
  assert.equal(calls.length, 0);
});

test('runFixedTests refuses a source that changes or disappears', async (t) => {
  const { paths, calls, run } = await setup(t);
  const recorded = (await run()).run.fixedTests;
  await rejects(run(red, {}, () => writeFileSync(paths[1], '// edited\n')), /requirement test source changed/);
  assert.equal(calls.length, 1);
  await rejects(run(green, { recorded }), /requirement test changed since the base run/);
  assert.equal(calls.length, 0);
  await rejects(run(red, {}, () => rmSync(paths[0])), /existing test source changed/);
  assert.equal(calls.length, 1);
});

test('runFixedTests rejects unusable process results and incomplete reports', async (t) => {
  const { run } = await setup(t);
  const failed = ['adds label'];
  const report = tap(cases.requirement, failed);
  const unusable: readonly (readonly [Partial<WorkExecResult>, RegExp])[] = [
    [{ timedOut: true }, /requirement test timed out/],
    [{ exitCode: null, signal: 'SIGKILL' }, /stopped by SIGKILL/],
    [{ stdoutTruncated: true }, /too much output/],
    [{ stderrTruncated: true }, /too much output/],
    [{ stdout: Buffer.alloc(0) }, /complete report/],
    [{ exitCode: 0 }, /complete report/],
    [{ exitCode: 9 }, /exit 9/],
    [{ stdout: Buffer.from(report.slice(0, report.indexOf('# duration_ms'))) }, /complete report/],
    [{ stdout: Buffer.from(report.replace("'ERR_ASSERTION'", "'ERR_TEST_FAILURE'")) }, /complete report/],
  ];
  for (const [change, pattern] of unusable) {
    await rejects(run({ ...red, requirement: reply(cases.requirement, failed, change) }), pattern);
  }
  const skipped = tap(cases.existing, []).replace('ok 2 - keeps order', 'ok 2 - keeps order # SKIP')
    .replace('# pass 2', '# pass 1').replace('# skipped 0', '# skipped 1');
  await rejects(run({ ...red, existing: reply(cases.existing, [], { stdout: Buffer.from(skipped) }) }), /existing test did not/);
  await rejects(run(red, { executor: async () => { throw new Error('no process'); } }), /existing test could not run: no process/);
});

test('runFixedTests requires the expected outcome and the same cases on each stage', async (t) => {
  const { calls, run } = await setup(t);
  const recorded = (await run()).run.fixedTests;
  await rejects(run(green), /requirement test must fail at least one assertion/);
  await rejects(run({ ...red, existing: reply(cases.existing, ['keeps order']) }), /existing test failed on the base: keeps order/);
  assert.equal(calls.length, 1);
  await rejects(run({ ...red, requirement: reply(['keeps order', 'adds label'], ['adds label']) }), /distinct case names/);
  await rejects(run(red, { recorded }), /requirement test failed on the head: adds label/);
  await rejects(run({ ...green, requirement: reply(['adds filter']) }, { recorded }), /differ from the base run/);
  await rejects(run({ ...green, existing: reply(['keeps totals']) }, { recorded }), /differ from the base run/);
  await rejects(run(green, { recorded: { ...recorded, requirement: recorded.existing } }), /not a valid fixed test pair/);
  assert.equal(calls.length, 0);
});

test('runFixedTests reports both outcomes when the head fails assertions', async (t) => {
  const { calls, run } = await setup(t);
  const recorded = (await run()).run.fixedTests;
  const failures: readonly (readonly [readonly string[], readonly string[], string])[] = [
    [['keeps order'], [], 'The existing test failed on the head: keeps order.'],
    [[], ['adds label'], 'The requirement test failed on the head: adds label.'],
    [['keeps order'], cases.requirement,
      'The existing test failed on the head: keeps order. The requirement test failed on the head: adds filter; adds label.'],
  ];
  for (const [existing, requirement, message] of failures) {
    const replies = { existing: reply(cases.existing, existing), requirement: reply(cases.requirement, requirement) };
    const error = await run(replies, { recorded }).then(() => undefined, (reason: unknown) => reason);
    assert.ok(error instanceof FixedTestAssertionError);
    assert.equal(error.message, message);
    assert.equal(calls.length, 2);
    assert.deepEqual(error.results, {
      existing: {
        ...recorded.existing, failed: existing, exitCode: existing.length > 0 ? 1 : 0,
        stdoutDigest: sha256(tap(cases.existing, existing)),
      },
      requirement: {
        ...recorded.requirement, failed: requirement, exitCode: requirement.length > 0 ? 1 : 0,
        stdoutDigest: sha256(tap(cases.requirement, requirement)),
      },
    });
  }
});

test('runFixedTests exposes no outcomes without two complete, matching head reports', async (t) => {
  const { paths, calls, run } = await setup(t);
  const recorded = (await run()).run.fixedTests;
  const existing = reply(cases.existing, ['keeps order']);
  const failed = ['adds label'];
  const plain = async (result: Promise<unknown>, pattern: RegExp, count: number): Promise<void> => {
    await assert.rejects(result, (error: unknown) => {
      assert.ok(error instanceof FixedTestError);
      assert.equal(error instanceof FixedTestAssertionError, false);
      assert.equal('results' in error, false);
      assert.match(error.message, pattern);
      return true;
    });
    assert.equal(calls.length, count);
  };
  const refused: readonly (readonly [Replies, RegExp, number])[] = [
    [{ ...green, existing: reply(['keeps totals', 'renamed'], ['renamed']) }, /existing test failed on the head: renamed/, 1],
    [{ ...green, existing: reply(['keeps totals'], ['keeps totals']) }, /existing test failed on the head: keeps totals/, 1],
    [{ ...green, existing: reply(cases.existing, ['keeps order'], { stdout: Buffer.alloc(0) }) }, /complete report/, 1],
    [{ ...green, existing: reply(cases.existing, ['keeps order'], { exitCode: null, signal: 'SIGKILL' }) }, /stopped by SIGKILL/, 1],
    [{ ...red, existing: reply(['keeps totals', 'renamed']) }, /differ from the base run/, 2],
    [{ existing, requirement: reply(['adds filter', 'renamed']) }, /differ from the base run/, 2],
    [{ existing, requirement: reply(['adds filter', 'renamed'], ['renamed']) }, /requirement test failed on the head: renamed/, 2],
    [{ existing, requirement: reply(cases.requirement, failed, { stdout: Buffer.alloc(0) }) }, /complete report/, 2],
    [{ existing, requirement: reply(cases.requirement, failed, { timedOut: true }) }, /requirement test timed out/, 2],
  ];
  for (const [replies, pattern, count] of refused) await plain(run(replies, { recorded }), pattern, count);
  await plain(run({ ...red, existing }), /existing test failed on the base: keeps order/, 1);
  const editDuringSecond = (): void => {
    if (calls.length === 2) writeFileSync(paths[0], '// edited\n');
  };
  await plain(run({ ...red, existing }, { recorded }, editDuringSecond), /existing test source changed/, 2);
});
