import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { runCli } from '../cli-main.js';
import { fixture as cliFixture, isolatedCliEnv } from '../cli-pure.test.fixture.js';
import { withAmbientEnv } from '../core/signing-env.js';
import type { BoundedCommand, BoundedHost } from './bounded-command.js';
import { fixture } from './specialized-runners.test.fixture.js';
import { runUiVerify } from './verify.js';

const DEFAULT_LIMIT_MS = 1_800_000;
type VerifyOptions = Parameters<typeof runUiVerify>[0];

class FakeChild extends EventEmitter {
  pid: number | undefined = 4_242;
  readonly stdout = Object.assign(new EventEmitter(), { destroy: () => undefined });
  readonly stderr = Object.assign(new EventEmitter(), { destroy: () => undefined });
  kill(): boolean { return true; }
  unref(): void {}
  end(code: number): void {
    this.emit('exit', code, null);
    this.emit('close', code, null);
  }
}

async function setup(t: TestContext) {
  const { worktreeRoot, cachePaths } = await fixture(t);
  await writeFile(join(worktreeRoot, 'playwright.config.ts'), 'export default {};');
  const verify = (options: Partial<VerifyOptions>) => withAmbientEnv({ PATH: '' },
    () => runUiVerify({ worktreeRoot, cachePaths, trustStatus: 'trusted', ...options }));
  return { worktreeRoot, verify };
}

function fakeHost(run: (child: FakeChild, timers: ReadonlyMap<number, () => void>) => void, launched = true) {
  const requests: BoundedCommand[] = [];
  const timers = new Map<number, () => void>();
  let kills = 0;
  const host: BoundedHost = {
    spawn: (request) => {
      const child = new FakeChild();
      if (!launched) child.pid = undefined;
      requests.push(request);
      queueMicrotask(() => { run(child, timers); });
      return child;
    },
    after: (ms, fire) => (timers.set(ms, fire), () => { timers.delete(ms); }),
    killTree: () => { kills += 1; },
    onInterrupt: () => () => undefined,
    reraise: () => undefined,
  };
  return { host, requests, kills: () => kills };
}

for (const packConfig of [{}, { command: 'synthetic' }]) {
  const kind = 'command' in packConfig ? 'custom' : 'playwright';

  test(`the ${kind} executor gets the effective limit and a late exit 0 is an error`, async (t) => {
    const { verify } = await setup(t);
    const limits: number[] = [];
    const run = (timedOut: boolean, timeoutMs?: number) => verify({
      packConfig: { ...packConfig, ...(timeoutMs === undefined ? {} : { timeoutMs }) },
      executor: async (_command, _args, _cwd, _env, limit) => {
        limits.push(limit);
        return { exitCode: 0, timedOut, stdout: '', stderr: '' };
      },
    });
    const normal = await run(false);
    assert.equal(normal.status, 'pass');
    assert.equal(Object.hasOwn(normal, 'timedOut'), false);
    const late = await run(true, 500);
    assert.equal(late.status, 'error');
    assert.equal(late.status === 'error' && late.error, 'Timed out after 500ms');
    assert.deepEqual(limits, [DEFAULT_LIMIT_MS, 500]);
  });

  test(`the ${kind} process is stopped at its limit even when it then exits 0`, async (t) => {
    const { verify } = await setup(t);
    for (const timeoutMs of [undefined, 500]) {
      const limit = timeoutMs ?? DEFAULT_LIMIT_MS;
      const fake = fakeHost((child, timers) => {
        timers.get(limit)?.();
        child.end(0);
      });
      const report = await verify({ host: fake.host, packConfig: { ...packConfig, ...(timeoutMs === undefined ? {} : { timeoutMs }) } });
      assert.equal(report.status, 'error');
      assert.equal(report.status === 'error' && report.error, `Timed out after ${limit}ms`);
      assert.equal(fake.kills(), 1);
    }
  });
}

test('bounded processes keep their exit results, output limit, arguments and local CLI', async (t) => {
  const { worktreeRoot, verify } = await setup(t);
  const fake = fakeHost((child) => {
    child.stdout.emit('data', Buffer.from('out'));
    child.stderr.emit('data', Buffer.from('err'));
    child.end(3);
  });
  const custom = await verify({ host: fake.host, packConfig: { command: 'synthetic --flag' } });
  assert.ok(custom.status === 'fail');
  assert.deepEqual([custom.exitCode, custom.stdout, custom.stderr], [3, 'out', 'err']);
  await verify({ host: fake.host, specFilter: 'smoke' });
  const cli = join(worktreeRoot, 'node_modules', '@playwright', 'test', 'cli.js');
  await mkdir(join(cli, '..'), { recursive: true });
  await writeFile(cli, '');
  await verify({ host: fake.host, specFilter: 'smoke' });

  const [shell, onPath, local] = fake.requests;
  assert.ok(shell && onPath && local);
  assert.deepEqual([shell.command, shell.args], ['synthetic --flag', undefined]);
  assert.equal(onPath.command, 'playwright');
  assert.deepEqual([onPath.args?.[0], ...onPath.args?.slice(-2) ?? []], ['test', '--', 'smoke']);
  assert.equal(local.command, process.execPath);
  assert.deepEqual(local.args?.slice(0, 2), [cli, 'test']);
  assert.ok(fake.requests.every(({ cwd, maxBuffer }) => cwd === worktreeRoot && maxBuffer === 16 * 1024 * 1024));
});

test('a missing Playwright CLI keeps its message and other launch failures keep theirs', async (t) => {
  const { verify } = await setup(t);
  const launch = async (code: string, packConfig = {}) => {
    const { host } = fakeHost((child) => { child.emit('error', Object.assign(new Error('synthetic'), { code })); }, false);
    const report = await verify({ host, packConfig });
    return report.status === 'error' ? report.error : report.status;
  };
  assert.equal(await launch('ENOENT'), 'Playwright CLI was not found in the project or on PATH.');
  assert.equal(await launch('EACCES'), 'Command could not start (EACCES)');
  assert.equal(await launch('ENOENT', { command: 'synthetic' }), 'Command could not start (ENOENT)');
});

test('the verify command passes its limit to the work executor and fails when that executor times out', async (t) => {
  const { cwd, home } = cliFixture(t);
  await writeFile(join(cwd, '.svega.json'), JSON.stringify({ verify: { command: 'synthetic', timeoutMs: 500 } }));
  const limits: number[] = [];
  const invoke = async (timedOut: boolean, ...args: string[]) => {
    let stdout = '';
    const code = await withAmbientEnv(isolatedCliEnv, () => runCli([...args, '--cwd', cwd, '--home', home, '--json'], {
      env: isolatedCliEnv,
      stdout: (data) => { stdout += data; },
      stderr: () => undefined,
      workExecutor: async (_command, _args, { timeoutMs }) => {
        limits.push(timeoutMs);
        return { exitCode: 0, signal: null, timedOut, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), durationMs: 0 };
      },
    }));
    return { code, stdout };
  };
  assert.equal((await invoke(false, 'trust', 'approve')).code, 0);
  assert.equal((await invoke(false, 'verify')).code, 0);
  const late = await invoke(true, 'verify');
  assert.equal(late.code, 1);
  assert.match(late.stdout, /"error": "Timed out after 500ms"/);
  assert.deepEqual(limits, [500, 500]);
});
