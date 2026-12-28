import { mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type test from 'node:test';
import type { FixedTestPair } from '../types.js';
import { runFixedTests } from './fixed-tests.js';
import { BASE_SHA, scratch } from './repro-root.test.fixture.js';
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

export { cases, green, red, reply, setup, sources, tap, type Options, type Replies };
