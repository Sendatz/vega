import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { after, before } from 'node:test';
import type { DoctorCheck } from '../types.js';
import { runDoctor } from './doctor.js';
import { execFixtureGit } from './git-setup.test.fixture.js';

let minimalSvegaRoot = '';
let minimalSvegaBin = '';

let okChecks: readonly DoctorCheck[] = [];
let warnChecks: readonly DoctorCheck[] = [];

before(async () => {
  minimalSvegaRoot = await mkdtemp(join(tmpdir(), 'svega-doctor-runtime-stub-'));
  await Promise.all([
    mkdir(join(minimalSvegaRoot, 'bin'), { recursive: true }),
    mkdir(join(minimalSvegaRoot, 'dist'), { recursive: true }),
  ]);
  minimalSvegaBin = join(minimalSvegaRoot, 'bin', 'svega');
  await Promise.all([
    writeFile(join(minimalSvegaRoot, 'package.json'), '{"name":"@sendatz/vega","version":"0.0.0"}\n'),
    writeFile(minimalSvegaBin, '#!/usr/bin/env node\n'),
    writeFile(join(minimalSvegaRoot, 'dist', 'cli.js'), 'export {};\n'),
  ]);
  okChecks = await doctorChecksFor({
    'tsconfig.json': JSON.stringify({
      compilerOptions: {
        strict: true,
        noUncheckedIndexedAccess: true,
        exactOptionalPropertyTypes: true,
        noImplicitReturns: true,
        noFallthroughCasesInSwitch: true,
      },
    }),
    '.dependency-cruiser.cjs': 'module.exports = {};\n',
    'index.ts': 'export const value = 1;\n',
    'index.test.ts': 'export {};\n',
  });
  warnChecks = await doctorChecksFor({
    'tsconfig.json': JSON.stringify({
      compilerOptions: {
        strict: true,
        noImplicitReturns: true,
        noFallthroughCasesInSwitch: true,
      },
    }),
    'index.ts': '// @ts-ignore\nexport const value = 1;\n// eslint-disable-next-line\nexport const other = 2;\n',
  });
});

after(async () => {
  if (minimalSvegaRoot) await rm(minimalSvegaRoot, { recursive: true, force: true });
});

async function doctorChecksFor(
  files: Record<string, string>,
  unreadableFiles: readonly string[] = [],
): Promise<readonly DoctorCheck[]> {
  const directory = await mkdtemp(join(tmpdir(), 'svega-doctor-test-'));
  const repo = join(directory, 'repo');
  try {
    const homeDir = join(directory, 'home');
    await Promise.all([mkdir(repo), mkdir(homeDir)]);
    execFixtureGit(repo, ['init']);
    await writeFile(join(repo, 'package.json'), JSON.stringify({ name: 'fixture' }));
    await Promise.all(Object.entries(files).map(([name, content]) => writeFile(join(repo, name), content)));
    await Promise.all(unreadableFiles.map((name) => chmod(join(repo, name), 0o000)));
    const report = await runDoctor({
      cwd: repo,
      homeDir,
      svegaRoot: minimalSvegaRoot,
      svegaBin: minimalSvegaBin,
      env: { PATH: '', HOME: homeDir, SVEGA_CACHE_DIR: join(directory, 'cache') },
    });
    return report.checks;
  } finally {
    await Promise.all(unreadableFiles.map((name) => chmod(join(repo, name), 0o644)));
    await rm(directory, { recursive: true, force: true });
  }
}

test('doctor reports ok when all strict tsconfig flags are enabled', () => {
  const check = okChecks.find((entry) => entry.id === 'tsconfig-strictness');
  assert.equal(check?.status, 'ok');
  assert.equal(check?.message, 'tsconfig.json strictness 100/100 (all strict flags enabled)');
});

test('doctor warns and lists missing strict tsconfig flags', () => {
  const check = warnChecks.find((entry) => entry.id === 'tsconfig-strictness');
  assert.equal(check?.status, 'warn');
  assert.equal(
    check?.message,
    'tsconfig.json strictness 60/100 — missing: noUncheckedIndexedAccess, exactOptionalPropertyTypes',
  );
});

test('doctor reports ok repo hygiene for a clean TypeScript repository', () => {
  const check = okChecks.find((entry) => entry.id === 'repo-hygiene');
  assert.equal(check?.status, 'ok');
  assert.equal(check?.message, 'repo hygiene 100/100 (2 source, 1 test, 0 suppressions)');
});

test('doctor warns on repo hygiene without depcruise config and with comment suppressions', () => {
  const check = warnChecks.find((entry) => entry.id === 'repo-hygiene');
  assert.equal(check?.status, 'warn');
  assert.equal(check?.message, 'repo hygiene 40/100 — 0 oversized, 2 suppressions, depcruise=no');
});

test('doctor warns instead of aborting when a source file is unreadable', { skip: process.platform === 'win32' }, async () => {
  const checks = await doctorChecksFor({
    'tsconfig.json': '{}',
    'index.ts': 'export const value = 1;\n',
  }, ['index.ts']);
  const check = checks.find((entry) => entry.id === 'repo-hygiene');
  assert.equal(check?.status, 'warn');
  assert.match(check?.message ?? '', /^repo hygiene check failed: .*EACCES/);
});
