import assert from 'node:assert/strict';

import { mkdir, writeFile } from 'node:fs/promises';

import { delimiter, join } from 'node:path';

import { after, before, test } from 'node:test';

import { formatFormalReportText, resolveExternalQuint, runFormalChecks } from './formal.js';

import { fixture, inProcessGit, missingCli } from './specialized-runners.test.fixture.js';

const savedGitEnv: Record<string, string | undefined> = {};

before(() => {
  for (const key of ['GIT_CONFIG_NOSYSTEM', 'GIT_CONFIG_GLOBAL', 'GIT_ATTR_NOSYSTEM']) savedGitEnv[key] = process.env[key];
  process.env.GIT_CONFIG_NOSYSTEM = '1';
  process.env.GIT_CONFIG_GLOBAL = '/dev/null';
  process.env.GIT_ATTR_NOSYSTEM = '1';
});

after(() => {
  for (const [key, val] of Object.entries(savedGitEnv)) {
    if (val === undefined) delete process.env[key];
    else process.env[key] = val;
  }
});

test('Quint discovers nested models, applies optional manifest settings and supports selecting a spec', async (t) => {
  const { worktreeRoot } = await fixture(t);
  const formalDir = join(worktreeRoot, 'models');
  const nestedDir = join(formalDir, 'nested');
  await mkdir(nestedDir, { recursive: true });
  await writeFile(join(formalDir, 'queue.qnt'), '');
  await writeFile(join(formalDir, 'queue.broken.qnt'), '');
  await writeFile(join(nestedDir, 'ledger.qnt'), '');
  await writeFile(join(formalDir, 'manifest.json'), JSON.stringify({
    specs: [{ id: 'queue-proof', file: 'queue.qnt', main: 'Queue', invariant: 'safe' }],
  }));
  const calls: string[][] = [];
  const options = {
    worktreeRoot, formalDirs: ['models', nestedDir], quintBin: 'quint',
    executor: async (command: string, args: readonly string[]) => {
      calls.push([command, ...args]);
      return { exitCode: 0, stdout: '[ok] No violation found', stderr: '' };
    },
  };
  const one = await runFormalChecks({ ...options, specId: 'queue-proof' });
  assert.equal(one.status, 'pass');
  assert.deepEqual(calls, [['quint', 'verify', join(formalDir, 'queue.qnt'), '--main', 'Queue', '--invariant', 'safe']]);
  assert.match(formatFormalReportText(one), /queue-proof/);
  const all = await runFormalChecks({ ...options, all: true });
  assert.deepEqual(all.results.map(({ id }) => id).sort(), ['ledger', 'queue-proof']);
  assert.equal((await runFormalChecks({ ...options, specId: 'unknown' })).status, 'error');
});

test('Quint normalizes array manifests and forwards verification settings', async (t) => {
  const { worktreeRoot } = await fixture(t);
  await writeFile(join(worktreeRoot, 'model.qnt'), '');
  const manifestPath = join(worktreeRoot, 'manifest.json');
  const spec = { id: 'proof', file: 'model.qnt', invariant: 'safe', bounds: '12', args: ['--verbosity=1'] };
  await writeFile(manifestPath, JSON.stringify([spec]));
  const report = await runFormalChecks({
    worktreeRoot, formalDirs: ['.'],
    executor: async (_command, args) => {
      assert.deepEqual(args, [
        'verify', join(worktreeRoot, 'model.qnt'), '--invariant', 'safe', '--max-steps', '12', '--verbosity=1',
      ]);
      return { exitCode: 0, stdout: '', stderr: '' };
    },
  });
  assert.equal(report.status, 'pass');
  await writeFile(manifestPath, JSON.stringify([{ ...spec, args: ['--out', 'output.json'] }]));
  assert.equal((await runFormalChecks({
    worktreeRoot, formalDirs: ['.'], executor: async () => assert.fail('Unsafe args must be rejected before execution'),
  })).status, 'error');
});

test('Quint reports drift from committed, staged, unstaged and untracked covered files', async (t) => {
  const { worktreeRoot } = await fixture(t);
  const git = async (...args: string[]) => inProcessGit(worktreeRoot, args);
  const write = (file: string, text = '') => writeFile(join(worktreeRoot, file), text);
  const manifest = (sha: string) => write('manifest.json', JSON.stringify([{
    id: 'model', file: 'model.qnt', invariant: 'safe', syncedCommitSha: sha,
    coveredFiles: ['committed.ts', 'staged.ts', 'unstaged.ts', 'untracked.ts'],
  }]));
  await git('init', '--quiet');
  await git('config', 'user.name', 'Fixture');
  await git('config', 'user.email', 'fixture@example.test');
  for (const file of ['model.qnt', 'committed.ts', 'staged.ts', 'unstaged.ts']) await write(file);
  await git('add', '.');
  await git('commit', '--quiet', '-m', 'Baseline');
  const base = (await git('rev-parse', 'HEAD')).trim();
  await manifest(base);
  const options = {
    worktreeRoot, formalDirs: ['.'],
    executor: async () => ({ exitCode: 0, stdout: '', stderr: '' }),
  };
  assert.equal((await runFormalChecks(options)).status, 'pass');
  await write('committed.ts', 'committed');
  await git('commit', '--quiet', '-am', 'Change covered code');
  await write('staged.ts', 'staged');
  await git('add', 'staged.ts');
  await write('staged.ts');
  await write('unstaged.ts', 'unstaged');
  await write('untracked.ts', 'untracked');
  const drift = await runFormalChecks(options);
  assert.deepEqual(drift.results[0]?.driftedFiles, ['committed.ts', 'staged.ts', 'unstaged.ts', 'untracked.ts']);
  assert.match(formatFormalReportText(drift), /unstaged\.ts/);
  assert.equal(drift.results[0]?.status, 'drift');
  assert.equal(drift.status, 'drift');
  const failure = await runFormalChecks({
    ...options, executor: async () => ({ exitCode: 1, stdout: '[violation] Counterexample', stderr: '' }),
  });
  assert.equal(failure.status, 'fail');
  await manifest('0'.repeat(base.length));
  const unknown = await runFormalChecks(options);
  assert.equal(unknown.status, 'drift');
  assert.match(formatFormalReportText(unknown), /could not verify/i);
});

test('Quint mutant checks require a counterexample and report surviving mutants', async (t) => {
  const { worktreeRoot } = await fixture(t);
  const directory = join(worktreeRoot, 'models');
  await mkdir(directory);
  await writeFile(join(directory, 'model.qnt'), '');
  await writeFile(join(directory, 'model.broken.qnt'), '');
  await writeFile(join(directory, 'manifest.json'), JSON.stringify([{
    id: 'model', file: 'model.qnt', invariant: 'safe',
  }]));
  const violation = { exitCode: 1, stdout: '\u001b[31m[violation]\u001b[0m Found an issue', stderr: '' };
  const pass = { exitCode: 0, stdout: '[ok] No violation found', stderr: '' };
  const options = { worktreeRoot, formalDirs: ['models'], verifyMutants: true };
  const result = await runFormalChecks({
    ...options, executor: async (_command, args) => args[1]?.endsWith('.broken.qnt') ? violation : pass,
  });
  assert.equal(result.status, 'pass');
  assert.deepEqual(result.results.map(({ mutant, status }) => [mutant, status]), [[false, 'pass'], [true, 'pass']]);
  assert.match(formatFormalReportText(result), /mutant.*counterexample/i);
  const survived = await runFormalChecks({ ...options, executor: async () => pass });
  assert.equal(survived.status, 'fail');
  assert.equal(survived.results[1]?.status, 'fail');
  const brokenBackend = await runFormalChecks({
    ...options, executor: async (_command, args) => args[1]?.endsWith('.broken.qnt')
      ? { exitCode: 1, stdout: '', stderr: 'Java missing' } : pass,
  });
  assert.equal(brokenBackend.status, 'inconclusive');
  const invalidModel = await runFormalChecks({ ...options, verifyMutants: false, executor: async () => violation });
  assert.equal(invalidModel.status, 'fail');
});

test('Quint prefers the worktree binary, then the nearest formal binary, then PATH', async (t) => {
  const { root, worktreeRoot } = await fixture(t);
  const formalDir = join(root, 'pack', 'models');
  const worktreeBin = join(worktreeRoot, 'node_modules', '.bin');
  const formalBin = join(root, 'pack', 'node_modules', '.bin');
  const externalBin = join(root, 'external-bin');
  await Promise.all([formalDir, worktreeBin, formalBin, externalBin].map((dir) => mkdir(dir, { recursive: true })));
  await writeFile(join(formalDir, 'model.qnt'), '');
  await writeFile(join(formalDir, 'manifest.json'), JSON.stringify([{ id: 'model', file: 'model.qnt', invariant: 'safe' }]));
  const local = join(worktreeBin, 'quint');
  const packed = join(formalBin, 'quint');
  const external = join(externalBin, 'quint');
  await writeFile(local, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  await writeFile(packed, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  await writeFile(external, '#!/bin/sh\nexit 0\n', { mode: 0o755 });

  const resolved = await resolveExternalQuint({
    worktreeRoot,
    packDirs: [join(root, 'pack')],
    env: { PATH: [worktreeBin, formalBin, externalBin].join(delimiter) },
  });
  assert.equal(resolved.binary, external);
  assert.ok(resolved.skippedLocal.includes(local));
  assert.ok(resolved.skippedLocal.includes(packed));

  const withoutExternal = await resolveExternalQuint({
    worktreeRoot,
    packDirs: [join(root, 'pack')],
    env: { PATH: [worktreeBin, formalBin].join(delimiter) },
  });
  assert.equal(withoutExternal.binary, undefined);
  assert.ok(withoutExternal.skippedLocal.includes(local));
});

test('Quint reports a missing CLI as inconclusive', async (t) => {
  const { worktreeRoot } = await fixture(t);
  await writeFile(join(worktreeRoot, 'model.qnt'), '');
  await writeFile(join(worktreeRoot, 'manifest.json'), JSON.stringify([{ id: 'model', file: 'model.qnt', invariant: 'safe' }]));
  const report = await runFormalChecks({
    worktreeRoot, formalDirs: ['.'],
    executor: missingCli,
  });
  assert.equal(report.status, 'inconclusive');
  assert.match(formatFormalReportText(report), /quint.*not found/i);
});
