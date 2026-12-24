import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';

import { ensureDir, resolveCacheRoot } from '../core/cache.js';
import type { CustomCheckDefinition, TestModeSpec } from '../types.js';
import type { BoundedCommand, BoundedHost } from './bounded-command.js';
import { runGenericCustomChecks, runGenericTest } from './generic.js';
import { MISSION_PROCESS_LIMITS } from './ts-js.js';

class FakeStream extends EventEmitter {
  destroy(): void {}
}

class FakeChild extends EventEmitter {
  readonly stdin = new FakeStream();
  readonly stdout = new FakeStream();
  readonly stderr = new FakeStream();
  readonly pid = 4_242;
  kill(): boolean { return true; }
  unref(): void {}
  end(code: number | null, signal: NodeJS.Signals | null = null): void {
    this.emit('exit', code, signal);
    this.emit('close', code, signal);
  }
}

type Script = (child: FakeChild, passDeadline: () => void) => void;

const overrun: Script = (child, passDeadline) => {
  child.stdout.emit('data', Buffer.from('ok 1 - adds\n'));
  child.stderr.emit('data', Buffer.from('partial diagnostics'));
  passDeadline();
};
const exits = (code: number | null, stdout = '', stderr = ''): Script => (child) => {
  child.stdout.emit('data', Buffer.from(stdout));
  child.stderr.emit('data', Buffer.from(stderr));
  child.end(code, code === null ? 'SIGSEGV' : null);
};

async function fixture(t: test.TestContext, script: Script) {
  const cache = resolveCacheRoot();
  await ensureDir(cache);
  const root = await realpath(await mkdtemp(join(cache, 'svega-generic-bounded-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const worktreeRoot = join(root, 'repo');
  await mkdir(worktreeRoot);
  const requests: BoundedCommand[] = [];
  const deadlines: number[] = [];
  let kills = 0;
  let child = new FakeChild();
  const host: BoundedHost = {
    spawn: (request) => {
      requests.push(request);
      child = new FakeChild();
      return child;
    },
    after: (ms, run) => {
      if (requests.length > deadlines.length) {
        deadlines.push(ms);
        queueMicrotask(() => { script(child, run); });
      }
      return () => undefined;
    },
    killTree: () => {
      kills += 1;
      queueMicrotask(() => { child.end(0); });
    },
    onInterrupt: () => () => undefined,
    reraise: () => undefined,
  };
  const env = { PATH: '/usr/bin:/bin', KEPT: 'kept', SVEGA_SIGNING_KEY: 'synthetic', NODE_TEST_CONTEXT: 'child' };
  const check = async (extra: Partial<CustomCheckDefinition> = {}) => {
    const options = {
      profile: { worktreeRoot }, trustStatus: 'trusted', env, host,
      policy: { checks: [{ id: 'bounded', command: 'tool "a b" | cat', ...extra }] },
    } as unknown as Parameters<typeof runGenericCustomChecks>[0];
    const [result] = await runGenericCustomChecks(options);
    assert.ok(result);
    return result;
  };
  const run = (command: string, spec: Partial<TestModeSpec> = {}) => runGenericTest({
    worktreeRoot, cacheRoot: join(root, 'cache'), mode: 'unit', trustStatus: 'trusted', env, host, spec: { command, ...spec },
  });
  return { worktreeRoot, requests, deadlines, kills: () => kills, check, run };
}

test('a custom check stopped at its deadline is not run even when the command then exits zero', async (t) => {
  const f = await fixture(t, overrun);
  const result = await f.check({ timeoutMs: 850 });
  assert.equal(result.execution, 'not-run');
  assert.equal(result.error, 'Timed out after 850ms\npartial diagnostics');
  assert.deepEqual(result.findings, []);
  assert.deepEqual(f.deadlines, [850]);
  assert.equal(f.kills(), 1);
});

test('commands without a positive limit get the finite mission deadline', async (t) => {
  const f = await fixture(t, overrun);
  for (const extra of [{}, { timeoutMs: 0 }, { timeoutMs: -1 }]) assert.equal((await f.check(extra)).execution, 'not-run');
  const result = await f.run('suite');
  assert.equal(result.status, 'error');
  assert.equal(result.exitCode, 1);
  assert.deepEqual(result.execution, { status: 'not-run' });
  assert.equal(result.stdout, 'ok 1 - adds\n');
  assert.equal(result.stderr, `Timed out after ${MISSION_PROCESS_LIMITS.timeout}ms\npartial diagnostics`);
  assert.deepEqual(f.deadlines, Array.from({ length: 4 }, () => MISSION_PROCESS_LIMITS.timeout));
});

test('an ordinary exit code keeps its output and findings', async (t) => {
  const report = JSON.stringify([{ ruleId: 'layer', file: 'a.js', line: 1, severity: 'error', message: 'Debt' }]);
  const checked = await (await fixture(t, exits(7, report))).check({ parser: 'vega-json', timeoutMs: 850 });
  assert.equal(checked.execution, 'failure');
  assert.equal(checked.error, undefined);
  assert.deepEqual(checked.findings.map(({ ruleId }) => ruleId), ['layer']);

  const tested = await (await fixture(t, exits(4, 'suite', 'failed'))).run('suite');
  assert.deepEqual([tested.status, tested.exitCode, tested.stdout, tested.stderr], ['fail', 4, 'suite', 'failed']);
  assert.equal((await (await fixture(t, exits(0))).check()).execution, 'success');
});

test('a command that crashes, overflows or cannot start is not run and keeps its diagnostics', async (t) => {
  const cases: readonly (readonly [Script, string])[] = [
    [exits(null, '', 'crashed'), 'Command ended by SIGSEGV\ncrashed'],
    [(child) => { child.stdout.emit('data', Buffer.alloc(16 * 1024 * 1024 + 1)); }, 'stdout exceeded 16777216 bytes'],
    [(child) => { child.emit('error', Object.assign(new Error(), { code: 'ENOENT' })); }, 'Command could not start (ENOENT)'],
  ];
  for (const [script, error] of cases) {
    const result = await (await fixture(t, script)).check();
    assert.equal(result.execution, 'not-run');
    assert.equal(result.error, error);
  }
});

test('a shell command keeps its text, directory, output limit and filtered environment', async (t) => {
  const f = await fixture(t, exits(0));
  await f.check();
  const [request] = f.requests;
  assert.equal(request?.command, 'tool "a b" | cat');
  assert.equal(request?.args, undefined);
  assert.equal(request?.cwd, f.worktreeRoot);
  assert.equal(request?.maxBuffer, 16 * 1024 * 1024);
  assert.equal(request?.env['KEPT'] === 'kept', true);
  assert.equal(request?.env['SVEGA_SIGNING_KEY'] === undefined, true);
  assert.equal(request?.env['NODE_TEST_CONTEXT'] === undefined, true);
});

test('direct Node and read-only launches keep their executable and arguments', { skip: process.platform !== 'darwin' }, async (t) => {
  const f = await fixture(t, exits(0));
  const files = ['batch (1ms)\nlast', 'check.cjs'];
  for (const file of files) await writeFile(join(f.worktreeRoot, file), '');
  const nodeArgs = ['--test', '--test-reporter=spec', ...files];
  const nodeCommand = [process.execPath, ...nodeArgs].map((word) => `'${word}'`).join(' ');
  await f.run(nodeCommand);
  await f.run(nodeCommand, { readOnlyWorktree: true });
  await f.run('suite | cat', { readOnlyWorktree: true });
  const profile = `(version 1)(allow default)(deny file-write* (subpath ${JSON.stringify(f.worktreeRoot)}))`;
  assert.deepEqual(f.requests.map(({ command, args }) => [command, args]), [
    [process.execPath, nodeArgs],
    ['/usr/bin/sandbox-exec', ['-p', profile, process.execPath, ...nodeArgs]],
    ['/usr/bin/sandbox-exec', ['-p', profile, '/bin/sh', '-c', 'suite | cat']],
  ]);
});
