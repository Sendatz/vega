import assert from 'node:assert/strict';
import type { PathLike, RmOptions } from 'node:fs';
import fsPromises, { mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { basename, dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fixture } from './specialized-runners.test.fixture.js';
import { runUiVerify } from './verify.js';

type VerifyOptions = Parameters<typeof runUiVerify>[0];
type Executor = NonNullable<VerifyOptions['executor']>;

const exit = (exitCode: number, timedOut = false) => ({ exitCode, timedOut, stdout: '', stderr: '' });

async function setup(t: TestContext) {
  const { root, worktreeRoot, cachePaths } = await fixture(t);
  const configPath = join(root, 'external.config.mjs');
  await writeFile(configPath, 'export default {};');
  const verify = (executor: Executor, options: Partial<VerifyOptions> = {}) =>
    runUiVerify({ worktreeRoot, cachePaths, configPath, executor, ...options });
  return { root, worktreeRoot, cachePaths, verify };
}

async function produce(env: NodeJS.ProcessEnv) {
  const cacheDir = env.PLAYWRIGHT_TRANSFORM_CACHE_DIR;
  const reportPath = env.SVEGA_REPORT_PATH;
  const artifactDir = env.SVEGA_ARTIFACT_DIR;
  assert.ok(cacheDir && reportPath && artifactDir);
  const transient = join(cacheDir, 'nested', 'transient.js');
  await mkdir(dirname(transient), { recursive: true });
  await writeFile(transient, 'transient');
  await mkdir(artifactDir);
  await writeFile(join(artifactDir, 'trace.txt'), 'trace');
  await writeFile(reportPath, '{}');
  return { cacheDir, transient, reportPath, artifactDir };
}

function gate() {
  let open: () => void = () => undefined;
  const opened = new Promise<void>((resolve) => { open = resolve; });
  return { open: () => { open(); }, opened };
}

const outcomes = [
  ['a pass', () => exit(0), 'pass'],
  ['a failed exit', () => exit(1), 'fail'],
  ['a timeout', () => exit(0, true), 'error'],
  ['a thrown executor', () => { throw new Error('synthetic'); }, 'error'],
  ['a thrown null-prototype record', () => { throw Object.create(null); }, 'error'],
] as const;

for (const [name, settle, status] of outcomes) {
  test(`UI verification removes only its transform cache after ${name}`, async (t) => {
    const { cachePaths, verify } = await setup(t);
    const sibling = join(cachePaths.evidenceDir, 'sibling');
    await mkdir(sibling, { recursive: true });
    await writeFile(join(sibling, 'keep.txt'), 'keep');
    let produced: Awaited<ReturnType<typeof produce>> | undefined;
    const report = await verify(async (_command, _args, _cwd, env) => {
      produced = await produce(env);
      return settle();
    });
    assert.equal(report.status, status);
    assert.ok(produced);
    await assert.rejects(stat(produced.cacheDir), { code: 'ENOENT' });
    assert.deepEqual((await readdir(cachePaths.evidenceDir)).sort(),
      [basename(dirname(produced.reportPath)), 'sibling'].sort());
    assert.equal(await readFile(produced.reportPath, 'utf8'), '{}');
    assert.equal(await readFile(join(produced.artifactDir, 'trace.txt'), 'utf8'), 'trace');
    assert.equal(await readFile(join(sibling, 'keep.txt'), 'utf8'), 'keep');
  });
}

test('UI verification keeps the transform cache of an invocation that is still running', async (t) => {
  const { verify } = await setup(t);
  const started = gate();
  const release = gate();
  let held: Awaited<ReturnType<typeof produce>> | undefined;
  let quick: Awaited<ReturnType<typeof produce>> | undefined;
  const running = verify(async (_command, _args, _cwd, env) => {
    held = await produce(env);
    started.open();
    await release.opened;
    return exit(0);
  });
  try {
    await Promise.race([started.opened, running]);
    const finished = await verify(async (_command, _args, _cwd, env) => {
      quick = await produce(env);
      return exit(1);
    });
    assert.equal(finished.status, 'fail');
    assert.ok(held && quick);
    assert.notEqual(held.cacheDir, quick.cacheDir);
    await assert.rejects(stat(quick.cacheDir), { code: 'ENOENT' });
    assert.equal(await readFile(held.transient, 'utf8'), 'transient');
    release.open();
    assert.equal((await running).status, 'pass');
    await assert.rejects(stat(held.cacheDir), { code: 'ENOENT' });
  } finally {
    release.open();
    await running;
  }
});

test('UI verification creates no transform cache for dry runs or rejected requests', async (t) => {
  const { root, worktreeRoot, verify } = await setup(t);
  const local = join(worktreeRoot, 'local.config.mjs');
  await writeFile(local, 'export default {};');
  const never: Executor = async () => assert.fail('must not execute');
  const reports = [
    await verify(never, { dryRun: true }),
    await verify(never, { configPath: local }),
    await verify(never, { configPath: 'missing.mjs' }),
    await verify(never, { packConfig: { command: 'synthetic' } }),
  ];
  assert.deepEqual(reports.map(({ status }) => status), ['dry-run', 'error', 'error', 'error']);
  assert.deepEqual((await readdir(root)).sort(), ['external.config.mjs', 'target']);
});

const replacements = [
  ['a pass', () => exit(0), ''],
  ['a timeout', () => exit(0, true), 'Timed out after 7ms\n'],
  ['a thrown executor', () => { throw new Error('synthetic'); }, 'synthetic\n'],
  ['a thrown null-prototype record', () => { throw Object.create(null); }, 'Unprintable thrown value.\n'],
] as const;

for (const [name, settle, primary] of replacements) {
  test(`UI verification preserves a directory that replaced its transform cache after ${name}`, async (t) => {
    const { root, verify } = await setup(t);
    const moved = join(root, 'moved-cache');
    let produced: Awaited<ReturnType<typeof produce>> | undefined;
    const report = await verify(async (_command, _args, _cwd, env) => {
      produced = await produce(env);
      await rename(produced.cacheDir, moved);
      await mkdir(produced.cacheDir);
      await writeFile(join(produced.cacheDir, 'different-owner'), 'keep');
      return settle();
    }, { packConfig: { timeoutMs: 7 } });
    assert.ok(produced);
    assert.ok(report.status === 'error');
    assert.ok(report.error.startsWith(
      `${primary}Could not remove Playwright transform cache ${produced.cacheDir}: `), report.error);
    assert.equal(report.reportPath, produced.reportPath);
    assert.equal(await readFile(join(produced.cacheDir, 'different-owner'), 'utf8'), 'keep');
    assert.equal(await readFile(join(moved, 'nested', 'transient.js'), 'utf8'), 'transient');
    assert.equal(await readFile(produced.reportPath, 'utf8'), '{}');
  });
}

test('UI verification accepts a transform cache the run already removed', async (t) => {
  const { verify } = await setup(t);
  const report = await verify(async (_command, _args, _cwd, env) => {
    const { cacheDir } = await produce(env);
    await rm(cacheDir, { recursive: true });
    return exit(0);
  });
  assert.equal(report.status, 'pass');
});

test('UI verification reports a transform cache it cannot remove instead of passing', async (t) => {
  const { root, cachePaths, verify } = await setup(t);
  const moved = join(root, 'moved-evidence');
  let cacheDir = '';
  const report = await verify(async (_command, _args, _cwd, env) => {
    ({ cacheDir } = await produce(env));
    await rename(cachePaths.evidenceDir, moved);
    await writeFile(cachePaths.evidenceDir, '');
    return exit(0);
  });
  assert.ok(report.status === 'error');
  assert.ok(report.error.startsWith(`Could not remove Playwright transform cache ${cacheDir}: `));
  assert.ok(report.reportPath);
  assert.equal(await readFile(join(moved, basename(cacheDir), 'nested', 'transient.js'), 'utf8'), 'transient');
});

const relocations = [
  ['nothing', async () => undefined, undefined],
  ['an empty directory', async (evidenceDir: string) => { await mkdir(evidenceDir); }, 0],
  ['another occupant at the cache path', async (_evidenceDir: string, cacheDir: string) => {
    await mkdir(cacheDir, { recursive: true });
    await writeFile(join(cacheDir, 'different-owner'), 'keep');
  }, 2],
] as const;

for (const [name, occupy, entries] of relocations) {
  test(`UI verification reports a moved evidence directory that left ${name}`, async (t) => {
    const { root, cachePaths, verify } = await setup(t);
    const moved = join(root, 'moved-evidence');
    let cacheDir = '';
    const report = await verify(async (_command, _args, _cwd, env) => {
      ({ cacheDir } = await produce(env));
      await rename(cachePaths.evidenceDir, moved);
      await occupy(cachePaths.evidenceDir, cacheDir);
      return exit(0);
    });
    assert.ok(report.status === 'error');
    assert.equal(report.error,
      `Could not remove Playwright transform cache ${cacheDir}: Error: parent directory changed`);
    assert.equal(await readFile(join(moved, basename(cacheDir), 'nested', 'transient.js'), 'utf8'), 'transient');
    assert.equal(await readdir(cachePaths.evidenceDir, { recursive: true })
      .then((names) => names.length, () => undefined), entries);
  });
}

async function verifyWithRemoval(t: TestContext, remove: (path: string, real: () => Promise<void>) => Promise<void>) {
  const { verify } = await setup(t);
  let cacheDir = '';
  const original = fsPromises.rm;
  const mocked = t.mock.method(fsPromises, 'rm', async (path: PathLike, options?: RmOptions) =>
    path === cacheDir ? remove(cacheDir, () => original(path, options)) : original(path, options));
  syncBuiltinESMExports();
  try {
    const report = await verify(async (_command, _args, _cwd, env) => {
      ({ cacheDir } = await produce(env));
      return exit(0);
    });
    assert.ok(report.status === 'error');
    return { cacheDir, error: report.error };
  } finally {
    mocked.mock.restore();
    syncBuiltinESMExports();
  }
}

test('UI verification reports a transform cache recreated as it is removed', async (t) => {
  const { cacheDir, error } = await verifyWithRemoval(t, async (path, real) => {
    await real();
    await mkdir(path);
    await writeFile(join(path, 'late-writer'), 'keep');
  });
  assert.equal(error, `Could not remove Playwright transform cache ${cacheDir}: Error: still present after removal`);
  assert.equal(await readFile(join(cacheDir, 'late-writer'), 'utf8'), 'keep');
});

test('UI verification reports a transform cache left behind by a missing nested entry', async (t) => {
  const { cacheDir, error } = await verifyWithRemoval(t, async () => {
    throw Object.assign(new Error('nested entry missing'), { code: 'ENOENT' });
  });
  assert.equal(error, `Could not remove Playwright transform cache ${cacheDir}: Error: nested entry missing`);
  assert.equal(await readFile(join(cacheDir, 'nested', 'transient.js'), 'utf8'), 'transient');
});
