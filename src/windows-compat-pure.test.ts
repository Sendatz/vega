import assert from 'node:assert/strict';
import { existsSync, renameSync } from 'node:fs';
import fsPromises, { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { evaluateHookEvent } from './adapters/hook-bridge.js';
import { sameFilesystemPath } from './adapters/orchestrators.js';
import { generateScheduleArtifact } from './adapters/schedules.js';
import { shellInvocation } from './cli-main.js';
import { resolveShellCommandLaunch } from './core/agent-router.js';
import { acquireLock, releaseLock } from './core/lock.js';
import { resolvePackSource } from './core/pack-sources.js';
import { matchesProtectedPath, mergePolicyPacks } from './core/policy-pack.js';

async function packFixture(t: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'svega-windows-compat-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const pack = join(root, 'pack');
  const worktreeRoot = join(root, 'repo');
  await mkdir(pack);
  await mkdir(worktreeRoot);
  await writeFile(join(pack, 'svega-pack.json'), JSON.stringify({ version: 1, id: 'shared', name: 'Shared', scope: 'team' }));
  return () => resolvePackSource(
    { id: 'shared', source: `file:${pack}`, scope: 'team', addedAt: '2026-01-01T00:00:00.000Z' },
    { cachePacksDir: join(root, 'cache'), worktreeRoot },
  );
}

function denySnapshotRename(t: TestContext, code: string): void {
  const original = fsPromises.rename;
  const mocked = t.mock.method(fsPromises, 'rename', async (from: string, to: string) => {
    if (basename(dirname(to)) === 'snapshots') throw Object.assign(new Error(`${code}: rename`), { code });
    return original(from, to);
  });
  syncBuiltinESMExports();
  t.after(() => {
    mocked.mock.restore();
    syncBuiltinESMExports();
  });
}

for (const code of ['EPERM', 'EACCES']) {
  test(`a pack resolves again when renaming onto its existing snapshot fails with ${code}`, async (t) => {
    const resolvePack = await packFixture(t);
    const first = await resolvePack();
    assert.equal((await resolvePack()).packDir, first.packDir);
    denySnapshotRename(t, code);
    assert.equal((await resolvePack()).packDir, first.packDir);
    const manifest = join(first.packDir, 'svega-pack.json');
    await writeFile(manifest, `${await readFile(manifest, 'utf8')}\n`);
    await assert.rejects(resolvePack(), /snapshot has changed/);
  });

  test(`an ${code} rename failure without an existing snapshot is reported unchanged`, async (t) => {
    const resolvePack = await packFixture(t);
    denySnapshotRename(t, code);
    await assert.rejects(resolvePack(), { code });
  });
}

test('worktree paths match across Windows separators and drive-letter case only', () => {
  assert.equal(sameFilesystemPath('C:/work/runner/work/wt', 'c:\\work\\runner\\work\\wt'), true);
  assert.equal(sameFilesystemPath('C:/work/runner/work/wt', 'D:\\work\\runner\\work\\wt'), false);
  assert.equal(sameFilesystemPath('C:/work/runner/work/wt', 'C:\\work\\runner\\work\\wt2'), false);
  assert.equal(sameFilesystemPath('/work/a\\b', '/work/a/b'), false);
});

test('protected paths match across Windows drive-letter case and separators', () => {
  const repoRoot = 'c:/work/runner/repo';
  const path = 'C:\\work\\runner\\repo\\src\\generated.ts';
  assert.equal(matchesProtectedPath({ pattern: 'src/generated.ts' }, path, repoRoot), true);
  assert.equal(matchesProtectedPath({ pattern: 'src/generated.ts' }, path, 'D:/work/runner/repo'), false);
  for (const drive of ['C', 'c']) {
    const pattern = `${drive}:/work/runner/repo/src`;
    assert.equal(matchesProtectedPath({ pattern }, path, repoRoot), true);
    assert.equal(matchesProtectedPath({ pattern }, path.replace('C:', 'c:'), repoRoot), true);
  }
});

test('write hooks block protected paths from Windows and POSIX working directories', () => {
  const policy = mergePolicyPacks([{
    layer: 'team', source: '/packs/shared',
    manifest: {
      version: 1, id: 'shared', name: 'Shared', scope: 'team',
      guard: { protectedPaths: [{
        id: 'generated', pattern: '**/generated.ts', reason: 'Generated file', suggestedCommand: 'npm run generate', enforce: 'locked',
      }] },
    },
  }]);
  const write = (fallbackCwd: string, path: string) => evaluateHookEvent({
    harness: 'claude', fallbackCwd, policy,
    rawJson: JSON.stringify({ tool_name: 'Write', tool_input: { file_path: path } }),
  }).allow;
  for (const cwd of ['C:\\work\\runner\\repo\\src', '/checkout']) {
    assert.equal(write(cwd, 'generated.ts'), false);
    assert.equal(write(cwd, 'nested\\generated.ts'), false);
    assert.equal(write(cwd, 'safe.ts'), true);
  }
  assert.equal(write('C:\\work\\runner\\repo\\src', 'c:/work/runner/repo/src/generated.ts'), false);
});

test('schedules keep explicit POSIX repository and cache paths', () => {
  for (const target of ['github-actions', 'launchd', 'cron', 'systemd'] as const) {
    const { files } = generateScheduleArtifact({
      target, mode: 'full-check', repoRoot: '/data/app', cacheRoot: '/runner/x/../cache dir',
    });
    const content = files.map((file) => file.content).join('\n');
    assert.match(content, /[='>]\/runner\/cache dir/);
    if (target !== 'github-actions') assert.match(content, /[ =>]\/data\/app/);
  }
});

test('shell commands use the platform shell', () => {
  const comSpec = 'C:\\Windows\\System32\\cmd.exe';
  const verbatim = { windowsVerbatimArguments: true };
  assert.deepEqual(shellInvocation('echo ok', 'win32', { ComSpec: comSpec }), [comSpec, ['/d', '/s', '/c', '"echo ok"'], verbatim]);
  assert.deepEqual(shellInvocation('echo ok', 'win32', {}), ['cmd.exe', ['/d', '/s', '/c', '"echo ok"'], verbatim]);
  assert.deepEqual(shellInvocation('echo ok', 'linux', { ComSpec: comSpec }), ['/bin/sh', ['-c', 'echo ok'], {}]);
});

test('npm runs through its JavaScript entry point, or cmd.exe on Windows without one', async () => {
  const { npmInvocation } = await import(new URL('../scripts/npm-exec.mjs', import.meta.url).href);
  assert.deepEqual(npmInvocation(['run', 'check'], 'win32', { npm_execpath: 'C:\\npm\\bin\\npm-cli.js' }),
    [process.execPath, ['C:\\npm\\bin\\npm-cli.js', 'run', 'check']]);
  assert.deepEqual(npmInvocation(['run', 'check'], 'win32', {}), ['cmd.exe', ['/d', '/s', '/c', 'npm', 'run', 'check']]);
  assert.deepEqual(npmInvocation(['run', 'check'], 'linux', { npm_execpath: '/usr/lib/yarn.js' }), ['npm', ['run', 'check']]);
});

for (const code of ['EPERM', 'EACCES']) {
  test(`directory lock contention reported as ${code} is detected only for an existing lock directory`, async (t) => {
    const locks = await mkdtemp(join(tmpdir(), 'svega-windows-lock-'));
    t.after(() => rm(locks, { recursive: true, force: true }));
    const renameDir = (from: string, to: string) => {
      if (existsSync(to)) throw Object.assign(new Error(`${code}: rename`), { code });
      renameSync(from, to);
    };
    const path = join(locks, 'job.lock');
    await mkdir(path);
    await writeFile(join(path, '2147483647-00000000-0000-0000-0000-000000000000.pid'), '');
    const held = await acquireLock(locks, 'job', { renameDir });
    await assert.rejects(acquireLock(locks, 'job', { renameDir }), { message: `Lock job is held by PID ${process.pid}` });
    await releaseLock(held);
    const denied = () => { throw Object.assign(new Error(`${code}: rename`), { code }); };
    await assert.rejects(acquireLock(locks, 'job', { renameDir: denied }), { code });
    await writeFile(path, '');
    await assert.rejects(acquireLock(locks, 'job', { renameDir: denied }), { code });
  });
}

for (const code of ['EPERM', 'EACCES']) {
  test(`an empty lock directory is removed and acquired when renaming onto it fails with ${code}`, async (t) => {
    const locks = await mkdtemp(join(tmpdir(), 'svega-windows-lock-'));
    t.after(() => rm(locks, { recursive: true, force: true }));
    await mkdir(join(locks, 'job.lock'));
    let attempts = 0;
    const renameDir = (from: string, to: string) => {
      if (++attempts > 3) throw new Error('acquireLock kept retrying an empty lock directory');
      if (existsSync(to)) throw Object.assign(new Error(`${code}: rename`), { code });
      renameSync(from, to);
    };
    const held = await acquireLock(locks, 'job', { renameDir });
    assert.equal(existsSync(join(held.path, held.ownerFile)), true);
    await releaseLock(held);
  });
}

test('cmd.exe receives shell commands verbatim so inner quotes survive', () => {
  const command = 'node -e "process.exit(1)"';
  const comSpec = 'C:\\Windows\\System32\\cmd.exe';
  assert.deepEqual(resolveShellCommandLaunch(command, 'win32', { ComSpec: comSpec }), {
    command: comSpec, args: ['/d', '/s', '/c', '"node -e "process.exit(1)""'], windowsVerbatimArguments: true,
  });
  assert.deepEqual(resolveShellCommandLaunch(command, 'linux', {}), { command: '/bin/sh', args: ['-c', command] });
});
