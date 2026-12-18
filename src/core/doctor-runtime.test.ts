import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { constants, copyFileSync, mkdirSync, readdirSync } from 'node:fs';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { measureBuild } from './build-identity.js';
import { resolveCacheRoot } from './cache.js';
import { assertOutsideWorktree, runDoctor } from './doctor.js';

const source = { sourceSha: 'a'.repeat(40), dirty: false } as const;
const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const cacheRoot = resolveCacheRoot();

async function createFixtureRoot(prefix: string): Promise<string> {
  assert.ok(isAbsolute(cacheRoot), `Test cache root must be an absolute path, got "${cacheRoot}"; set HOME, XDG_CACHE_HOME or SVEGA_CACHE_DIR`);
  await assertOutsideWorktree(projectRoot, cacheRoot);
  await mkdir(cacheRoot, { recursive: true });
  return mkdtemp(join(cacheRoot, prefix));
}

function copyFilteredTreeSync(srcDir: string, dstDir: string, skip?: RegExp): void {
  mkdirSync(dstDir, { recursive: true });
  for (const entry of readdirSync(srcDir, { withFileTypes: true })) {
    const s = join(srcDir, entry.name);
    if (skip?.test(s)) continue;
    const d = join(dstDir, entry.name);
    if (entry.isDirectory()) copyFilteredTreeSync(s, d, skip);
    else if (entry.isFile()) copyFileSync(s, d, constants.COPYFILE_FICLONE);
  }
}

async function createPackage(target: string, distTemplate?: string): Promise<void> {
  mkdirSync(target, { recursive: true });
  copyFilteredTreeSync(join(projectRoot, 'bin'), join(target, 'bin'));
  if (distTemplate !== undefined) {
    copyFilteredTreeSync(distTemplate, join(target, 'dist'));
  } else {
    copyFilteredTreeSync(join(projectRoot, 'dist'), join(target, 'dist'), /(?:\.test\.|\.(?:d\.ts|map)$)/i);
  }
  copyFileSync(join(projectRoot, 'package.json'), join(target, 'package.json'), constants.COPYFILE_FICLONE);
  await symlink(join(projectRoot, 'node_modules'), join(target, 'node_modules'));
  await writeFile(join(target, 'dist', 'build-identity.json'), JSON.stringify(await measureBuild(target, source)));
}

test('built doctor JSON reports identity of the executing package and entry', async () => {
  const fixtureRoot = await createFixtureRoot('doctor-runtime-');
  const home = join(fixtureRoot, 'home');
  const xdg = join(fixtureRoot, 'xdg');
  const work = join(fixtureRoot, 'work');
  const first = join(fixtureRoot, 'first');
  const second = join(fixtureRoot, 'second');
  const nodeBin = dirname(process.execPath);
  const env = {
    ...process.env,
    HOME: home,
    XDG_CONFIG_HOME: join(xdg, 'config'),
    XDG_CACHE_HOME: join(xdg, 'cache'),
    SVEGA_CACHE_DIR: join(fixtureRoot, 'cache'),
    NODE_COMPILE_CACHE: join(cacheRoot, 'v8-compile-cache'),
    PATH: `${nodeBin}${process.env.PATH === undefined ? '' : `:${process.env.PATH}`}`,
  };
  await Promise.all([mkdir(home, { recursive: true }), mkdir(xdg, { recursive: true }), mkdir(work, { recursive: true })]);
  try {
    await createPackage(first);
    await createPackage(second, join(first, 'dist'));
    const secondBuild = await measureBuild(second, { sourceSha: 'b'.repeat(40), dirty: true });
    await writeFile(join(second, 'dist', 'build-identity.json'), JSON.stringify(secondBuild));

    const run = (entry: string, extra: readonly string[] = []): Record<string, unknown> => {
      const output = execFileSync(process.execPath, [entry, 'doctor', '--json', '--cwd', work, '--home', home, ...extra], {
        cwd: work,
        env,
        encoding: 'utf8',
        timeout: 15000,
      });
      return JSON.parse(output) as Record<string, unknown>;
    };
    const firstReport = run(join(first, 'bin', 'svega'));
    const secondReport = run(join(second, 'bin', 'svega'));
    const firstRuntime = firstReport.runtime as { readonly status: string; readonly entryRealpath: string | null; readonly build: { readonly buildId: string } | null };
    const secondRuntime = secondReport.runtime as { readonly status: string; readonly entryRealpath: string | null; readonly build: { readonly buildId: string } | null };
    assert.equal(firstRuntime.status, 'matches');
    assert.equal(firstRuntime.entryRealpath, join(first, 'bin', 'svega'));
    assert.equal(secondRuntime.status, 'matches');
    assert.equal(secondRuntime.entryRealpath, join(second, 'bin', 'svega'));
    assert.notEqual(firstRuntime.build?.buildId, secondRuntime.build?.buildId);

    const symlinkEntry = join(fixtureRoot, 'svega-link');
    await symlink(join(first, 'bin', 'svega'), symlinkEntry);
    const symlinkReport = run(symlinkEntry);
    assert.equal((symlinkReport.runtime as typeof firstRuntime).status, 'matches');
    assert.equal((symlinkReport.runtime as typeof firstRuntime).entryRealpath, join(first, 'bin', 'svega'));

    const otherBinReport = run(join(first, 'bin', 'svega'), ['--svega-bin', join(second, 'bin', 'svega')]);
    assert.deepEqual(otherBinReport.runtime, firstReport.runtime);
    assert.deepEqual(otherBinReport.checks, firstReport.checks);
    assert.equal(otherBinReport.status, firstReport.status);

    const manifest = join(first, 'dist', 'build-identity.json');
    await rm(manifest);
    assert.equal((run(join(first, 'bin', 'svega')).runtime as typeof firstRuntime).status, 'missing');
    await writeFile(manifest, '{');
    assert.equal((run(join(first, 'bin', 'svega')).runtime as typeof firstRuntime).status, 'invalid');
    await writeFile(manifest, JSON.stringify({ ...await measureBuild(first, source), buildId: 'c'.repeat(64) }));
    assert.equal((run(join(first, 'bin', 'svega')).runtime as typeof firstRuntime).status, 'mismatch');

    const { formatDoctorReportText } = await import('./doctor.js');
    const textReport = firstReport as unknown as Parameters<typeof formatDoctorReportText>[0];
    assert.equal(formatDoctorReportText(textReport), formatDoctorReportText({
      ...textReport,
      runtime: { entryRealpath: null, status: 'missing', build: null },
    }));
    assert.deepEqual(firstReport.checks, secondReport.checks);
    assert.equal(firstReport.status, secondReport.status);
  } finally {
    await rm(fixtureRoot, { recursive: true, force: true });
  }
});

test('doctor reports unavailable identity when the process entry is missing', async () => {
  const fixtureRoot = await createFixtureRoot('doctor-runtime-unavailable-');
  const home = join(fixtureRoot, 'home');
  const entry = process.argv[1];
  try {
    await mkdir(home, { recursive: true });
    delete process.argv[1];
    const report = await runDoctor({
      cwd: fixtureRoot,
      homeDir: home,
      env: {
        HOME: home,
        XDG_CONFIG_HOME: join(home, 'config'),
        SVEGA_CACHE_DIR: join(fixtureRoot, 'cache'),
      },
    });
    assert.deepEqual(report.runtime, { entryRealpath: null, status: 'unavailable', build: null });
  } finally {
    if (entry === undefined) delete process.argv[1];
    else process.argv[1] = entry;
    await rm(fixtureRoot, { recursive: true, force: true });
  }
});
