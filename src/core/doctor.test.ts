import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { DoctorCheck } from '../types.js';
import { runDoctor } from './doctor.js';
import { execGit } from './git.js';

async function tsconfigCheckFor(compilerOptions: Record<string, boolean>): Promise<DoctorCheck | undefined> {
  const directory = await mkdtemp(join(tmpdir(), 'svega-doctor-test-'));
  try {
    const repo = join(directory, 'repo');
    const homeDir = join(directory, 'home');
    await Promise.all([mkdir(repo), mkdir(homeDir)]);
    await execGit(repo, ['init']);
    await writeFile(join(repo, 'package.json'), JSON.stringify({ name: 'fixture' }));
    await writeFile(join(repo, 'tsconfig.json'), JSON.stringify({ compilerOptions }));
    const report = await runDoctor({
      cwd: repo,
      homeDir,
      env: { PATH: process.env.PATH, HOME: homeDir, SVEGA_CACHE_DIR: join(directory, 'cache') },
    });
    return report.checks.find((entry) => entry.id === 'tsconfig-strictness');
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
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
