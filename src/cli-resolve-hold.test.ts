import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, delimiter } from 'node:path';
import test from 'node:test';
import { initEmptyMainGitRepo, runCliInProcess } from './cli-test-runner.test.fixture.js';
import { listAutomationHolds, recordAutomationHold, resolveAutomationHold } from './core/automation-hold.js';
import { resolveRepoStateDir } from './core/cache.js';
import { defaultWorkExecutor, type WorkExecutor } from './runners/work.js';

let sharedGhShim: string | undefined;

function getSharedGhShim(): string {
  if (sharedGhShim !== undefined) return sharedGhShim;
  const tmp = mkdtempSync(join(tmpdir(), 'svega-resolve-hold-gh-'));
  process.once('exit', () => {
    try { rmSync(tmp, { recursive: true, force: true }); } catch {}
  });
  const shim = join(tmp, 'gh');
  writeFileSync(shim, `#!/bin/sh
dir="\${0%/*}"
printf '%s\\n' "$PWD|$*" >> "$dir/calls.log"
IFS= read -r _out < "$dir/payload.out" || [ -n "$_out" ]
printf '%s' "$_out"
`, { mode: 0o755 });
  sharedGhShim = shim;
  return shim;
}

function createPausedGhBarrier(callsLog: string, login = 'reviewer', admin = true) {
  let notifyReady: (() => void) | undefined;
  let notifyContinue: (() => void) | undefined;
  const ready = new Promise<void>((resolve) => { notifyReady = resolve; });
  const gate = new Promise<void>((resolve) => { notifyContinue = resolve; });
  const payload = JSON.stringify({
    data: { viewer: { login }, repository: { nameWithOwner: 'acme/widget', viewerCanAdminister: admin } },
  });
  const workExecutor: WorkExecutor = async (command, args, options) => {
    if (command === 'gh') {
      appendFileSync(callsLog, `${options.cwd}|${args.join(' ')}\n`);
      notifyReady?.();
      await gate;
      const outBuf = Buffer.from(payload, 'utf8');
      const emptyBuf = Buffer.alloc(0);
      return {
        exitCode: 0,
        signal: null,
        timedOut: false,
        stdout: outBuf,
        stderr: emptyBuf,
        stdoutDigest: createHash('sha256').update(outBuf).digest('hex'),
        stderrDigest: createHash('sha256').update(emptyBuf).digest('hex'),
        stdoutTruncated: false,
        stderrTruncated: false,
        durationMs: 0,
      };
    }
    return defaultWorkExecutor(command, args, options);
  };
  return {
    workExecutor,
    waitUntilReady: () => ready,
    resume: () => { notifyContinue?.(); },
  };
}

function fixture(t: test.TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'svega-cli-resolve-hold-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, 'repo');
  const home = join(root, 'home');
  const cache = join(root, 'cache');
  const bin = join(root, 'bin');
  const env = {
    ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('SVEGA_'))),
    HOME: home, SVEGA_CACHE_DIR: cache, GIT_CONFIG_GLOBAL: join(home, '.gitconfig'), GIT_CONFIG_NOSYSTEM: '1', GIT_ATTR_NOSYSTEM: '1',
    PATH: `${bin}${delimiter}${process.env.PATH ?? ''}`,
  };
  initEmptyMainGitRepo(repo);
  const gitConfig = join(repo, '.git', 'config');
  const setOrigins = (...urls: string[]) => {
    const base = readFileSync(gitConfig, 'utf8').replace(/\[remote "origin"\][^[]*/u, '');
    writeFileSync(gitConfig, `${base}[remote "origin"]\n${urls.map((url) => `\turl = ${url}\n`).join('')}`);
  };
  setOrigins('https://github.com/acme/widget.git');
  const stateDir = resolveRepoStateDir(join(repo, '.git'), env);
  const calls = join(bin, 'calls.log');
  const run = (args: readonly string[], workExecutor?: WorkExecutor) =>
    runCliInProcess(args, {
      cwd: repo,
      env,
      timeoutMs: 60_000,
      ...(workExecutor === undefined ? {} : { workExecutor }),
    });
  const installGh = (login = 'reviewer', admin = true) => {
    mkdirSync(bin, { recursive: true });
    rmSync(join(bin, 'gh'), { force: true });
    symlinkSync(getSharedGhShim(), join(bin, 'gh'));
    writeFileSync(join(bin, 'payload.out'), JSON.stringify({
      data: { viewer: { login }, repository: { nameWithOwner: 'acme/widget', viewerCanAdminister: admin } },
    }));
  };
  const callCount = () => (existsSync(calls) ? readFileSync(calls, 'utf8').trim().split('\n').length : 0);
  return { root, repo, home, cache, bin, calls, stateDir, run, installGh, setOrigins, callCount };
}

async function seed(stateDir: string) {
  const holdDir = join(stateDir, 'automation');
  const first = await recordAutomationHold(holdDir, { revision: 'a'.repeat(40), featureId: 'build', reason: 'ci', policyDigest: 'b'.repeat(64) });
  const second = await recordAutomationHold(holdDir, { revision: 'c'.repeat(40), featureId: 'release', reason: 'release', policyDigest: 'd'.repeat(64) });
  const audited = await recordAutomationHold(holdDir, { revision: 'f'.repeat(40), featureId: 'lint', reason: 'feature', policyDigest: 'a'.repeat(64) });
  await resolveAutomationHold(holdDir, audited.id, 'prior-reviewer', 'prior audit');
  return { holdDir, first, second, audited };
}

function resolveArgs(id: string) {
  return ['pr', 'resolve-hold', id, '--by', 'reviewer', '--reason', 'recovery verified', '--recheck-ref', `sha256:${'e'.repeat(64)}`];
}

function snapshot(path: string): string {
  if (!existsSync(path)) return 'absent';
  return JSON.stringify(readFileSync(path));
}

test('resolves only the requested active hold after verifying the repository administrator', async (t) => {
  const task = fixture(t);
  const { holdDir, first, second, audited } = await seed(task.stateDir);
  task.installGh();
  const beforeOther = snapshot(join(holdDir, 'holds', `${second.id}.json`));
  const beforeAudit = snapshot(join(holdDir, 'resolutions', `${audited.id}.json`));
  const result = await task.run(['--json', ...resolveArgs(first.id)]);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), { resolved: { id: first.id, operator: 'reviewer' } });
  assert.equal(snapshot(join(holdDir, 'holds', `${second.id}.json`)), beforeOther);
  assert.equal(snapshot(join(holdDir, 'resolutions', `${audited.id}.json`)), beforeAudit);
  assert.equal(existsSync(join(holdDir, 'resolutions', `${first.id}.json`)), true);
  const calls = readFileSync(task.calls, 'utf8').trim().split('\n');
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.startsWith(`${task.repo}|api graphql --hostname github.com `), true);
});

test('rejects replay, a mismatched viewer, and a non-administrator without changing hold data', async (t) => {
  const task = fixture(t);
  const { holdDir, first, second } = await seed(task.stateDir);
  const before = snapshot(join(holdDir, 'holds', `${first.id}.json`));
  const beforeOther = snapshot(join(holdDir, 'holds', `${second.id}.json`));
  task.installGh('someone-else');
  assert.equal((await task.run(resolveArgs(first.id))).status, 1);
  task.installGh('reviewer', false);
  assert.equal((await task.run(resolveArgs(first.id))).status, 1);
  assert.equal(snapshot(join(holdDir, 'holds', `${first.id}.json`)), before);
  task.installGh();
  assert.equal((await task.run(resolveArgs(first.id))).status, 0);
  const callsBeforeReplay = task.callCount();
  assert.equal((await task.run(resolveArgs(first.id))).status, 1);
  assert.equal(task.callCount(), callsBeforeReplay);
  assert.equal(snapshot(join(holdDir, 'holds', `${second.id}.json`)), beforeOther);
});

test('rejects invalid arguments and command aliases without invoking GitHub or changing state', async (t) => {
  const task = fixture(t);
  const { holdDir, first } = await seed(task.stateDir);
  task.installGh();
  const before = snapshot(join(holdDir, 'holds', `${first.id}.json`));
  for (const args of [
    ['pr', 'resolve-hold', first.id, '--by', 'reviewer', '--reason', 'ok', '--recheck-ref', `sha256:${'0'.repeat(64)}`],
    ['pr', 'resolve-hold', first.id, '--by', 'reviewer', '--by', 'other', '--reason', 'ok', '--recheck-ref', `sha256:${'e'.repeat(64)}`],
    ['pr', 'resolve-hold', first.id, '--id', first.id],
    ['verdict', 'resolve-hold', first.id, '--by', 'reviewer', '--reason', 'ok', '--recheck-ref', `sha256:${'e'.repeat(64)}`],
  ]) assert.equal((await task.run(args)).status, 1);
  assert.equal(existsSync(task.calls), false);
  assert.equal(snapshot(join(holdDir, 'holds', `${first.id}.json`)), before);
});

test('rejects corrupt hold stores without invoking GitHub', async (t) => {
  const task = fixture(t);
  const { holdDir, first } = await seed(task.stateDir);
  writeFileSync(join(holdDir, 'holds', `${first.id}.json`), '{}');
  const before = snapshot(join(holdDir, 'holds', `${first.id}.json`));
  task.installGh();
  assert.equal((await task.run(resolveArgs(first.id))).status, 1);
  assert.equal(existsSync(task.calls), false);
  assert.equal(snapshot(join(holdDir, 'holds', `${first.id}.json`)), before);
});

test('supports explicit home and cwd options around global CLI options', async (t) => {
  const task = fixture(t);
  const { first } = await seed(task.stateDir);
  task.installGh();
  const result = await task.run(['--json', 'pr', ...resolveArgs(first.id).slice(1), '--home', task.home, '--cwd', task.repo]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, new RegExp(first.id));
});

test('rejects a concurrent hold resolution after administrator verification', async (t) => {
  const task = fixture(t);
  const { holdDir, first } = await seed(task.stateDir);
  task.installGh();
  const barrier = createPausedGhBarrier(task.calls);
  const running = task.run(resolveArgs(first.id), barrier.workExecutor);
  await barrier.waitUntilReady();
  await resolveAutomationHold(holdDir, first.id, 'another-operator', 'resolved concurrently');
  barrier.resume();
  const result = await running;
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /changed during operator verification/u);
  assert.equal(result.stdout, '');
});

test('rejects a repository origin change after administrator verification', async (t) => {
  const task = fixture(t);
  const { holdDir, first, second } = await seed(task.stateDir);
  task.installGh();
  const barrier = createPausedGhBarrier(task.calls);
  const running = task.run(resolveArgs(first.id), barrier.workExecutor);
  await barrier.waitUntilReady();
  task.setOrigins('https://github.com/acme/changed.git');
  barrier.resume();
  const result = await running;
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /changed during operator verification/u);
  assert.deepEqual((await listAutomationHolds(holdDir)).map((hold) => hold.id).sort(), [first.id, second.id].sort());
});

test('refuses multiple repository origins before invoking GitHub', async (t) => {
  const task = fixture(t);
  const { first } = await seed(task.stateDir);
  task.setOrigins('https://github.com/acme/widget.git', 'https://github.com/acme/other.git');
  task.installGh();
  const result = await task.run(resolveArgs(first.id));
  assert.equal(result.status, 1);
  assert.equal(existsSync(task.calls), false);
});
