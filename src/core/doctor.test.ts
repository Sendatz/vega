import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { DoctorCheck } from '../types.js';
import { runDoctor } from './doctor.js';
import { execGit } from './git.js';

async function doctorCheckFor(
  id: DoctorCheck['id'],
  files: Record<string, string>,
  unreadableFiles: readonly string[] = [],
): Promise<DoctorCheck | undefined> {
  const directory = await mkdtemp(join(tmpdir(), 'svega-doctor-test-'));
  const repo = join(directory, 'repo');
  try {
    const homeDir = join(directory, 'home');
    await Promise.all([mkdir(repo), mkdir(homeDir)]);
    await execGit(repo, ['init']);
    await writeFile(join(repo, 'package.json'), JSON.stringify({ name: 'fixture' }));
    await Promise.all(Object.entries(files).map(([name, content]) => writeFile(join(repo, name), content)));
    await Promise.all(unreadableFiles.map((name) => chmod(join(repo, name), 0o000)));
    const report = await runDoctor({
      cwd: repo,
      homeDir,
      env: { PATH: process.env.PATH, HOME: homeDir, SVEGA_CACHE_DIR: join(directory, 'cache') },
    });
    return report.checks.find((entry) => entry.id === id);
  } finally {
    await Promise.all(unreadableFiles.map((name) => chmod(join(repo, name), 0o644)));
    await rm(directory, { recursive: true, force: true });
  }
}

function tsconfigCheckFor(compilerOptions: Record<string, boolean>): Promise<DoctorCheck | undefined> {
  return doctorCheckFor('tsconfig-strictness', { 'tsconfig.json': JSON.stringify({ compilerOptions }) });
}

test('doctor reports ok when all strict tsconfig flags are enabled', async () => {
  const check = await tsconfigCheckFor({
    strict: true,
    noUncheckedIndexedAccess: true,
    exactOptionalPropertyTypes: true,
    noImplicitReturns: true,
    noFallthroughCasesInSwitch: true,
  });
  assert.equal(check?.status, 'ok');
  assert.equal(check?.message, 'tsconfig.json strictness 100/100 (all strict flags enabled)');
});

test('doctor warns and lists missing strict tsconfig flags', async () => {
  const check = await tsconfigCheckFor({
    strict: true,
    noImplicitReturns: true,
    noFallthroughCasesInSwitch: true,
  });
  assert.equal(check?.status, 'warn');
  assert.equal(
    check?.message,
    'tsconfig.json strictness 60/100 — missing: noUncheckedIndexedAccess, exactOptionalPropertyTypes',
  );
});

test('doctor reports ok repo hygiene for a clean TypeScript repository', async () => {
  const check = await doctorCheckFor('repo-hygiene', {
    'tsconfig.json': '{}',
    '.dependency-cruiser.cjs': 'module.exports = {};\n',
    'index.ts': 'export const value = 1;\n',
    'index.test.ts': 'export {};\n',
  });
  assert.equal(check?.status, 'ok');
  assert.equal(check?.message, 'repo hygiene 100/100 (2 source, 1 test, 0 suppressions)');
});

test('doctor warns on repo hygiene without depcruise config and with comment suppressions', async () => {
  const check = await doctorCheckFor('repo-hygiene', {
    'tsconfig.json': '{}',
    'index.ts': '// @ts-ignore\nexport const value = 1;\n// eslint-disable-next-line\nexport const other = 2;\n',
  });
  assert.equal(check?.status, 'warn');
  assert.equal(check?.message, 'repo hygiene 40/100 — 0 oversized, 2 suppressions, depcruise=no');
});

test('doctor warns instead of aborting when a source file is unreadable', async () => {
  const check = await doctorCheckFor('repo-hygiene', {
    'tsconfig.json': '{}',
    'index.ts': 'export const value = 1;\n',
  }, ['index.ts']);
  assert.equal(check?.status, 'warn');
  assert.match(check?.message ?? '', /^repo hygiene check failed: .*EACCES/);
});
