import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, renameSync } from 'node:fs';
import fsPromises, { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { inspectHarnessStatuses, installHarnesses } from './adapters/harness-installer.js';
import { evaluateHookEvent } from './adapters/hook-bridge.js';
import { detectOrchestrators, sameFilesystemPath } from './adapters/orchestrators.js';
import { generateScheduleArtifact } from './adapters/schedules.js';
import { shellInvocation } from './cli-main.js';
import { initCommittedGitRepo } from './cli-test-runner.test.fixture.js';
import { resolveShellCommandLaunch } from './core/agent-router.js';
import { tryExecGitSyncInProcess } from './core/git.js';
import { acquireLock, releaseLock } from './core/lock.js';
import { resolvePackSource, resolvePackSourceReadOnly } from './core/pack-sources.js';
import { pathApiFor } from './core/path-flavor.js';
import { matchesProtectedPath, mergePolicyPacks, resolvePackPath } from './core/policy-pack.js';
import { approveRepoTrust, computeConfigHash, evaluateRepoTrust } from './core/trust.js';
import { settledExit } from './runners/feature-step.js';
import { quoteShellArgument } from './runners/generic.js';
import { readBlob } from './runners/receipt-files.js';
import { matchesSpecLocation } from './runners/spec-location.js';
import { canonicalPath } from './runners/verify.js';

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
  assert.deepEqual(shellInvocation('echo ok', 'win32', {}), [process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', '"echo ok"'], verbatim]);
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

test('explicit POSIX and Windows paths keep their own path rules on every host', () => {
  assert.equal(pathApiFor('/repo/a').normalize('/repo/a'), '/repo/a');
  assert.equal(pathApiFor('/opt/svega').join('/opt/svega', 'worker.md'), '/opt/svega/worker.md');
  assert.equal(pathApiFor('C:/repo').normalize('C:/repo/a'), 'C:\\repo\\a');
  assert.equal(pathApiFor('\\\\host\\share').join('\\\\host\\share\\', 'a'), '\\\\host\\share\\a');
  assert.equal(resolvePackPath('D:\\packs\\one/STYLE.md', '/packs/one'), 'D:\\packs\\one\\STYLE.md');
  assert.equal(resolvePackPath('docs/STYLE.md', 'D:\\packs\\one'), 'D:\\packs\\one\\docs\\STYLE.md');
  assert.equal(resolvePackPath('${packDir}/STYLE.md', 'D:\\packs\\one'), 'D:\\packs\\one\\STYLE.md');
  assert.equal(resolvePackPath('/shared/STYLE.md', '/packs/one'), '/shared/STYLE.md');
  const configHash = computeConfigHash('config');
  for (const [given, key] of [['/projects/example/.', '/projects/example'], ['D:/projects/example/.', 'D:\\projects\\example']] as const) {
    const store = approveRepoTrust({ version: 1, repos: {}, trustedSources: [] }, given, configHash);
    assert.deepEqual(Object.keys(store.repos), [key]);
    assert.equal(evaluateRepoTrust({ repoRoot: key, configHash, hasExecutableConfig: true, store }).status, 'trusted');
  }
});

test('a forced Windows exit is reported as a runner kill only after a kill was requested', () => {
  const killed = { exitCode: null, signal: 'SIGKILL' };
  assert.deepEqual(settledExit(1, null, true, 'win32'), killed);
  assert.deepEqual(settledExit(1, null, false, 'win32'), { exitCode: 1, signal: null });
  assert.deepEqual(settledExit(0, null, true, 'win32'), { exitCode: 0, signal: null });
  assert.deepEqual(settledExit(1, null, true, 'linux'), { exitCode: 1, signal: null });
});

test('spec locations match Windows drive paths, file URLs and both separators', () => {
  const root = createHash('sha256').update('C:\\repo').digest('hex');
  for (const location of ['test\\a b.mjs', 'test/a b.mjs', 'C:\\repo\\test\\a b.mjs']) {
    assert.equal(matchesSpecLocation(location, 'C:\\repo\\test\\a b.mjs', root), true, location);
    assert.equal(matchesSpecLocation(location, 'file:///C:/repo/test/a%20b.mjs', root), true, location);
    assert.equal(matchesSpecLocation(location, 'D:\\repo\\test\\a b.mjs', root), false, location);
  }
  assert.equal(matchesSpecLocation('a b.mjs', 'C:\\repo\\test\\a b.mjs', root), false);
});

test('a path below a regular file is ENOTDIR even when the platform reports ENOENT', async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'svega-windows-errno-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'blobs'), 'not a directory');
  const original = fsPromises.realpath;
  const mocked = t.mock.method(fsPromises, 'realpath', (path: string) => original(path).catch((error: unknown) => {
    throw Object.assign(new Error('ENOENT: realpath', { cause: error }), { code: 'ENOENT' });
  }));
  syncBuiltinESMExports();
  t.after(() => {
    mocked.mock.restore();
    syncBuiltinESMExports();
  });
  await assert.rejects(canonicalPath(join(root, 'blobs', 'child', 'deeper')), { code: 'ENOTDIR' });
  await assert.rejects(readBlob(root, `blobs/${'a'.repeat(64)}`), { code: 'ENOTDIR' });
  assert.equal(await canonicalPath(join(root, 'missing', 'deeper')), join(root, 'missing', 'deeper'));
});

test('Windows hook commands are double quoted and OpenCode starts the script through node', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'svega-windows-hooks-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const settings = join(home, '.claude', 'settings.json');
  const plugin = join(home, '.config', 'opencode', 'plugins', 'svega-safety.js');
  const install = async (svegaBin: string) => {
    const options = { homeDir: home, env: {}, svegaRoot: process.cwd(), svegaBin };
    await installHarnesses({ ...options, harnesses: ['claude', 'opencode'] });
    const statuses = await inspectHarnessStatuses(options);
    for (const id of ['claude', 'opencode']) assert.equal(statuses.find(({ harness }) => harness === id)?.hookInstalled, true);
    const { hooks } = JSON.parse(await readFile(settings, 'utf8'));
    assert.equal(hooks.PreToolUse.length, 1);
    return { command: hooks.PreToolUse[0].hooks[0].command, plugin: await readFile(plugin, 'utf8') };
  };
  const script = await install('C:\\Program Files\\svega\\bin\\svega');
  assert.equal(script.command, '"C:\\Program Files\\svega\\bin\\svega" hook claude');
  assert.match(script.plugin, /spawnProcess\('node', \[file, \.\.\.args\], options\)/);
  assert.match(script.plugin, /spawnSync\("C:\\\\Program Files\\\\svega\\\\bin\\\\svega", \['hook', 'claude'\]/);
  assert.doesNotMatch((await install('C:\\svega\\svega.exe')).plugin, /spawnProcess/);
  assert.equal((await install('/opt/alt tools/svega')).command, "'/opt/alt tools/svega' hook claude");
});

test('test file arguments are quoted for the shell that runs them', () => {
  assert.equal(quoteShellArgument('C:\\a b\\it\'s.test.js', 'win32'), '"C:\\a b\\it\'s.test.js"');
  assert.equal(quoteShellArgument('C:\\100%\\a"b\\', 'win32'), '"C:\\100"^%"\\a""b\\\\"');
  assert.equal(quoteShellArgument("it's", 'linux'), "'it'\\''s'");
});

test('orchestrators are found through the Windows spelling of the search path', async (t) => {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'svega-windows-path-')));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await writeFile(join(directory, 'orca.EXE'), '', { mode: 0o755 });
  const find = (env: NodeJS.ProcessEnv, platform: NodeJS.Platform) => detectOrchestrators({ env, platform, homeDir: directory }).find(({ kind }) => kind === 'orca');
  assert.deepEqual(find({ Path: directory }, 'win32'), { kind: 'orca', available: true, path: join(directory, 'orca.EXE') });
  assert.deepEqual(find({ PATH: '', Path: directory }, 'win32'), { kind: 'orca', available: false });
  assert.deepEqual(find({ Path: directory }, 'linux'), { kind: 'orca', available: false });
});

test('a Windows symlink placeholder pack resolves only inside the worktree', async (t) => {
  const repo = join(await realpath(await mkdtemp(join(tmpdir(), 'svega-windows-link-'))), 'repo');
  const { platform } = process;
  t.after(() => { Object.defineProperty(process, 'platform', { value: platform }); return rm(dirname(repo), { recursive: true, force: true }); });
  initCommittedGitRepo(repo, { 'pack/svega-pack.json': '{"version":1,"id":"p","name":"P","scope":"team"}', inside: 'pack', escaping: '../outside', '../outside/svega-pack.json': '{}' });
  Object.defineProperty(process, 'platform', { value: 'win32' });
  for (const link of ['inside', 'escaping']) assert.equal(tryExecGitSyncInProcess(repo, ['update-index', '--add', '--cacheinfo', `120000,${'1'.repeat(40)},${link}`]), '');
  const resolvePack = (link: string) => resolvePackSourceReadOnly({ id: 'p', source: `./${link}`, addedAt: '2026-01-01T00:00:00.000Z' }, { cachePacksDir: join(repo, '../cache'), worktreeRoot: repo });
  assert.equal((await resolvePack('inside')).packDir, join(repo, 'pack'));
  await assert.rejects(resolvePack('escaping'), /stay inside the worktree/);
});
