import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('./cli.js', import.meta.url));
function snapshot() {
  return {
    schemaVersion: 1,
    repo: 'example/repo',
    generation: 2,
    revision: 3,
    now: 100,
    intervalMs: 10,
    watchLimit: 2,
    work: {
      capacity: { design: 1, implement: 2, 'full-check': 1, review: 1, land: 1 },
      candidates: [{ id: 'candidate', priority: 1, queuedAt: 4, dependsOn: [], ownedPaths: ['src/a.ts'], features: ['api'], resources: ['cpu'], approved: true }],
      ledger: [],
      queued: [],
    },
    watch: { previous: { entries: [], settled: [] }, targets: [], reads: [] },
    notices: { observed: [], delivered: [] },
  };
}

function sandbox(t: test.TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'svega-plan-next-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const env: NodeJS.ProcessEnv = {
    HOME: join(root, 'home'),
    XDG_CONFIG_HOME: join(root, 'config'),
    XDG_CACHE_HOME: join(root, 'xdg-cache'),
    SVEGA_CACHE_DIR: join(root, 'cache'),
    PATH: '',
  };
  const invoke = (argv: readonly string[], input = '') => {
    const { status, stdout, stderr } = spawnSync(process.execPath, [cli, ...argv],
      { cwd: root, env, input, encoding: 'utf8' });
    return { code: status, stdout, stderr };
  };
  const run = (args: readonly string[], input = '') => invoke(['task', 'plan-next', ...args], input);
  const plan = (value: unknown) => run(['--json'], JSON.stringify(value));
  return { root, env, invoke, run, plan };
}

test('plan-next prints one deterministic read-only round from stdin without writing state', (t) => {
  const { root, plan } = sandbox(t);
  const input = snapshot();
  const result = plan(input);
  assert.equal(result.code, 0, result.stderr);
  const output = JSON.parse(result.stdout) as Record<string, unknown>;
  assert.deepEqual(Object.keys(output), ['schemaVersion', 'repo', 'generation', 'revision', 'now', 'readOnly', 'work', 'watch', 'notices', 'status', 'nextCheckAt', 'waitingFor']);
  assert.equal(output.readOnly, true);
  assert.equal(output.status, 'ready');
  assert.deepEqual((output.work as { first: unknown }).first, { id: 'candidate', stage: 'implement' });
  assert.equal(result.stdout, JSON.stringify(output, null, 2) + '\n');
  assert.deepEqual(readdirSync(root), []);
  assert.equal(existsSync(join(root, 'cache')), false);
  assert.equal(existsSync(join(root, 'config')), false);
});

test('plan-next fails closed on invalid input, missing input, and unsupported arguments', (t) => {
  const { root, run } = sandbox(t);
  for (const [args, input, message] of [
    [['--json'], '{secret invalid', /Invalid JSON on stdin/],
    [['--json'], JSON.stringify({ repo: 'untrusted snapshot' }), /Invalid round snapshot/],
    [['--json'], '', /Missing JSON on stdin/],
    [['--json', '--unknown'], JSON.stringify(snapshot()), /Usage: svega task plan-next --json/],
    [['--json', '--merge'], JSON.stringify(snapshot()), /Usage: svega task plan-next --json/],
    [['--json', '--evidence', 'extra'], JSON.stringify(snapshot()), /Usage: svega task plan-next --json/],
    [['--json', 'extra'], JSON.stringify(snapshot()), /Usage: svega task plan-next --json/],
    [[], JSON.stringify(snapshot()), /Usage: svega task plan-next --json/],
    [['--json', '--home', 'sentinel-secret'], '', /Usage: svega task plan-next --json/],
    [['--json', '--cwd', 'sentinel-secret'], '', /Usage: svega task plan-next --json/],
    [['--json', '--home=sentinel-secret'], '', /Usage: svega task plan-next --json/],
    [['--json', '--cwd=sentinel-secret'], '', /Usage: svega task plan-next --json/],
    [['--json', '--json'], '', /Usage: svega task plan-next --json/],
    [['--json', '--'], '', /Usage: svega task plan-next --json/],
    [['--json', '--', 'execute-me'], '', /Usage: svega task plan-next --json/],
    [['--json', '--mystery', 'sentinel-secret'], '', /Usage: svega task plan-next --json/],
  ] as const) {
    const result = run(args, input);
    assert.notEqual(result.code, 0);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, message);
    assert.doesNotMatch(result.stderr, /secret invalid|untrusted snapshot|sentinel-secret|--unknown|--merge|--evidence|--home|--cwd|--mystery|execute-me|at .*\(/);
    assert.deepEqual(readdirSync(root), []);
  }
});

test('plan-next accepts global JSON before the command and keeps unrelated task routing', (t) => {
  const { invoke, root } = sandbox(t);
  const result = invoke(['--json', 'task', 'plan-next'], JSON.stringify(snapshot()));
  assert.equal(result.code, 0, result.stderr);
  assert.equal((JSON.parse(result.stdout) as { status: string }).status, 'ready');

  const help = invoke(['task', 'plan-next', '--help']);
  assert.equal(help.code, 0, help.stderr);
  assert.match(help.stdout, /plan-next --json/);

  const unrelated = invoke(['task', 'add', 'plan-next', '--help']);
  assert.equal(unrelated.code, 0, unrelated.stderr);
  assert.match(unrelated.stdout, /task add/);

  const optionValue = invoke(['task', '--home', 'plan-next', '--help']);
  assert.equal(optionValue.code, 0, optionValue.stderr);
  assert.doesNotMatch(optionValue.stdout, /Usage: svega task plan-next --json/);

  const afterSeparator = invoke(['task', '--help', '--', 'plan-next']);
  assert.equal(afterSeparator.code, 0, afterSeparator.stderr);
  assert.doesNotMatch(afterSeparator.stdout, /Usage: svega task plan-next --json/);

  for (const argv of [
    ['task', '--home', 'sentinel-secret', 'plan-next', '--json'],
    ['task', '--cwd', 'sentinel-secret', 'plan-next', '--json'],
    ['--home=sentinel-secret', 'task', 'plan-next', '--json'],
    ['--cwd=sentinel-secret', 'task', 'plan-next', '--json'],
  ]) {
    const invalidGlobalOption = invoke(argv);
    assert.notEqual(invalidGlobalOption.code, 0);
    assert.equal(invalidGlobalOption.stdout, '');
    assert.equal(invalidGlobalOption.stderr, 'svega: Usage: svega task plan-next --json\n');
  }
  assert.deepEqual(readdirSync(root), []);
});

test('plan-next rejects invalid grammar before reading stdin', async (t) => {
  const { root, env } = sandbox(t);
  const child = spawn(process.execPath, [cli, 'task', 'plan-next', '--json', '--home', 'sentinel-secret'], {
    cwd: root,
    env,
    stdio: 'pipe',
  });
  t.after(() => child.kill());
  const stdout: string[] = [];
  const stderr: string[] = [];
  child.stdout.setEncoding('utf8').on('data', (chunk: string) => stdout.push(chunk));
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => stderr.push(chunk));
  const code = await new Promise<number | null>((resolve, reject) => {
    const timeout = setTimeout(() => {
      child.kill();
      reject(new Error('plan-next waited for stdin before rejecting its arguments'));
    }, 1500);
    child.once('error', reject);
    child.once('exit', (exitCode) => {
      clearTimeout(timeout);
      resolve(exitCode);
    });
  });
  assert.notEqual(code, 0);
  assert.equal(stdout.join(''), '');
  assert.equal(stderr.join(''), 'svega: Usage: svega task plan-next --json\n');
  assert.deepEqual(readdirSync(root), []);
});

test('plan-next rejects non-allowlisted raw flags even when help is present', async (t) => {
  const { root, env, invoke } = sandbox(t);
  for (const args of [
    ['--json', '--sentinel-secret', '--help'],
    ['--json', '-h', '--sentinel-secret'],
    ['--json=sentinel-secret'],
    ['-hh'],
    ['--json', '--json', '--help'],
  ]) {
    const child = spawn(process.execPath, [cli, 'task', 'plan-next', ...args], {
      cwd: root,
      env,
      stdio: 'pipe',
    });
    const stdout: string[] = [];
    const stderr: string[] = [];
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => stdout.push(chunk));
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => stderr.push(chunk));
    const code = await new Promise<number | null>((resolve, reject) => {
      const timeout = setTimeout(() => {
        child.kill();
        reject(new Error('plan-next waited for stdin before rejecting its arguments'));
      }, 1500);
      child.once('error', reject);
      child.once('exit', (exitCode) => {
        clearTimeout(timeout);
        resolve(exitCode);
      });
    });
    assert.notEqual(code, 0);
    assert.equal(stdout.join(''), '');
    assert.equal(stderr.join(''), 'svega: Usage: svega task plan-next --json\n');
  }
  for (const args of [['--help'], ['-h']]) {
    const result = invoke(['task', 'plan-next', ...args]);
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /plan-next --json/);
    assert.equal(result.stderr, '');
  }
  assert.deepEqual(readdirSync(root), []);
});

test('plan-next preserves waiting and held states and carries notification receipts forward', (t) => {
  const { plan } = sandbox(t);
  const base = snapshot();
  const input = {
    ...base,
    work: { ...base.work, candidates: [], ledger: [
      { id: 'active', state: 'running' as const, stage: 'implement' as const, ownedPaths: ['src/active.ts'] },
      { id: 'held', state: 'held' as const, stage: 'review' as const, ownedPaths: ['src/held.ts'] },
    ] },
    notices: { observed: [{ target: 'job', sha: 'a'.repeat(40), attempt: 1, decision: 'failed' }], delivered: [] },
  };
  const first = plan(input);
  assert.equal(first.code, 0, first.stderr);
  const output = JSON.parse(first.stdout) as { status: string; revision: number; waitingFor: string[]; notices: { notify: unknown[]; delivered: unknown[] } };
  assert.equal(output.status, 'inspect');
  assert.equal(output.revision, 3);
  assert.deepEqual(output.notices.notify, input.notices.observed);
  assert.ok(output.waitingFor.includes('running'));
  assert.ok(output.waitingFor.includes('held'));
  const next = { ...input, revision: 4, notices: { observed: input.notices.observed, delivered: output.notices.delivered } };
  const second = plan(next);
  assert.equal(second.code, 0, second.stderr);
  const nextOutput = JSON.parse(second.stdout) as { revision: number; notices: { notify: unknown[] } };
  assert.equal(nextOutput.revision, 4);
  assert.deepEqual(nextOutput.notices.notify, []);
});

test('plan-next reports normal task help', (t) => {
  const { run, invoke } = sandbox(t);
  const result = run(['--help']);
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /plan-next --json/);

  const taskHelp = invoke(['task', '--help']);
  assert.equal(taskHelp.code, 0, taskHelp.stderr);
  const lines = taskHelp.stdout.trim().split('\n');
  const planNextIndex = lines.findIndex((line) => line.includes('svega task plan-next'));
  assert.notEqual(planNextIndex, -1);
  assert.equal(lines[planNextIndex]?.trim(), 'svega task plan-next --json');
  assert.equal(lines[planNextIndex + 1]?.trim(), 'svega task plan-waves --tasks <file|-> [--cwd <dir>] [--home <dir>] [--json]');
});

test('plan-next output does not depend on environment or current directory', (t) => {
  const { env, run } = sandbox(t);
  const input = JSON.stringify(snapshot());
  const first = run(['--json'], input);
  const otherCwd = mkdtempSync(join(tmpdir(), 'svega-plan-next-cwd-'));
  t.after(() => rmSync(otherCwd, { recursive: true, force: true }));
  const second = spawnSync(process.execPath, [cli, 'task', 'plan-next', '--json'], {
    cwd: otherCwd,
    env: { ...env, HOME: join(otherCwd, 'other-home'), SVEGA_CACHE_DIR: join(otherCwd, 'other-cache') },
    input,
    encoding: 'utf8',
  });
  assert.equal(first.code, 0, first.stderr);
  assert.equal(second.status, 0, second.stderr);
  assert.equal(first.stdout, second.stdout);
});
