import assert from 'node:assert/strict';

import { mkdir, writeFile } from 'node:fs/promises';

import { join } from 'node:path';

import { after, before, test } from 'node:test';

import { formatFormalReportText, probeQuintTool, runFormalChecks, runFormalGateChecks } from './formal.js';

import { fixture, inProcessGit } from './specialized-runners.test.fixture.js';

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

test('runFormalGateChecks enforces advisory vs required truth table, skips unrelated changes, and isolates drift from missing Quint', async (t) => {
  const { root, worktreeRoot } = await fixture(t);
  const git = async (...args: string[]) => inProcessGit(worktreeRoot, args);
  await git('init', '--quiet');
  await git('config', 'user.name', 'Fixture');
  await git('config', 'user.email', 'fixture@example.test');
  await mkdir(join(worktreeRoot, 'src', 'pay'), { recursive: true });
  await mkdir(join(worktreeRoot, 'src', 'ui'), { recursive: true });
  await mkdir(join(worktreeRoot, 'formal'), { recursive: true });
  await writeFile(join(worktreeRoot, 'src', 'pay', 'retry.ts'), 'export const retry = 1;\n');
  await writeFile(join(worktreeRoot, 'src', 'ui', 'button.ts'), 'export const label = "ok";\n');
  await writeFile(join(worktreeRoot, 'formal', 'retry.qnt'), 'module Retry {}\n');
  await writeFile(join(worktreeRoot, 'formal', 'retry.broken.qnt'), 'module Retry {}\n');
  await git('add', '.');
  await git('commit', '--quiet', '-m', 'Base');
  const baseSha = (await git('rev-parse', 'HEAD')).trim();

  const writeManifest = async (extra: Record<string, unknown> = {}) => {
    await writeFile(join(worktreeRoot, 'formal', 'manifest.json'), JSON.stringify({
      specs: [{
        id: 'retry-once',
        file: 'retry.qnt',
        main: 'Retry',
        invariant: 'atMostOnce',
        witnessTest: 'retryAfterDeliveryTest',
        bounds: '4',
        coveredFiles: ['src/pay/retry.ts'],
        syncedCommitSha: baseSha,
        ...extra,
      }],
    }));
  };
  await writeManifest();

  const externalBin = join(root, 'ext-bin');
  await mkdir(externalBin, { recursive: true });
  const fakeQuint = join(externalBin, 'quint');
  await writeFile(fakeQuint, '#!/bin/sh\necho "0.35.0"\n', { mode: 0o755 });
  const envWithQuint = { PATH: externalBin };
  const envNoQuint = { PATH: '' };
  const requiredSelector = [{
    source: 'repository' as const,
    id: 'retry-once',
    origin: { packId: 'proj', scope: 'project' as const, source: 'proj' },
  }];

  const probe = await probeQuintTool({
    worktreeRoot,
    env: envWithQuint,
    typedExecutor: async () => ({ kind: 'exit', exitCode: 0, stdout: '0.35.0\n', stderr: '' }),
  });
  assert.equal(probe.available, true);
  assert.equal(probe.version, '0.35.0');
  assert.equal(probe.path, fakeQuint);

  let unrelatedCalls = 0;
  const unrelated = await runFormalGateChecks({
    worktreeRoot,
    baseSha,
    changedPaths: ['src/ui/button.ts'],
    env: envWithQuint,
    typedExecutor: async () => {
      unrelatedCalls += 1;
      return { kind: 'exit', exitCode: 0, stdout: '[ok] No violation found', stderr: '' };
    },
  });
  assert.equal(unrelated.status, 'pass');
  assert.equal(unrelated.outcomes.length, 0);
  assert.equal(unrelated.invocations, 0);
  assert.equal(unrelatedCalls, 0);

  const allPassExecutor = async (_cmd: string, args: readonly string[]) => {
    if (args[0] === 'test') {
      return { kind: 'exit' as const, exitCode: 0, stdout: '  ok retryAfterDeliveryTest\n1 passing', stderr: '' };
    }
    if (args[1]?.endsWith('.broken.qnt')) {
      return { kind: 'exit' as const, exitCode: 1, stdout: '[violation] Found an issue', stderr: '' };
    }
    return { kind: 'exit' as const, exitCode: 0, stdout: '[ok] No violation found', stderr: '' };
  };

  const fullPass = await runFormalGateChecks({
    worktreeRoot,
    baseSha,
    changedPaths: ['src/pay/retry.ts'],
    requiredModelChecks: requiredSelector,
    env: envWithQuint,
    typedExecutor: allPassExecutor,
  });
  assert.equal(fullPass.status, 'pass');
  assert.equal(fullPass.invocations, 3);
  assert.equal(fullPass.outcomes[0]?.solverStatus, 'pass');
  assert.equal(fullPass.outcomes[0]?.mutantStatus, 'pass');
  assert.equal(fullPass.outcomes[0]?.witnessStatus, 'pass');
  assert.equal(fullPass.outcomes[0]?.driftStatus, 'current');
  assert.equal(fullPass.outcomes[0]?.blocking, false);

  const violationAdv = await runFormalGateChecks({
    worktreeRoot,
    baseSha,
    changedPaths: ['src/pay/retry.ts'],
    env: envWithQuint,
    typedExecutor: async () => ({ kind: 'exit', exitCode: 1, stdout: '[violation] Counterexample trace', stderr: '' }),
  });
  assert.equal(violationAdv.status, 'fail');
  assert.equal(violationAdv.outcomes[0]?.blocking, true);
  assert.equal(violationAdv.outcomes[0]?.solverStatus, 'fail');
  assert.ok(violationAdv.outcomes[0]?.traceDigest);

  const survivingMutant = await runFormalGateChecks({
    worktreeRoot,
    baseSha,
    changedPaths: ['src/pay/retry.ts'],
    env: envWithQuint,
    typedExecutor: async (_cmd, args) => args[0] === 'test'
      ? { kind: 'exit', exitCode: 0, stdout: '1 passing', stderr: '' }
      : { kind: 'exit', exitCode: 0, stdout: '[ok] No violation found', stderr: '' },
  });
  assert.equal(survivingMutant.status, 'fail');
  assert.equal(survivingMutant.outcomes[0]?.blocking, true);
  assert.equal(survivingMutant.outcomes[0]?.mutantStatus, 'fail');

  const failingWitness = await runFormalGateChecks({
    worktreeRoot,
    baseSha,
    changedPaths: ['src/pay/retry.ts'],
    env: envWithQuint,
    typedExecutor: async (_cmd, args) => {
      if (args[0] === 'test') return { kind: 'exit', exitCode: 1, stdout: '1 failing', stderr: '' };
      if (args[1]?.endsWith('.broken.qnt')) return { kind: 'exit', exitCode: 1, stdout: '[violation] Found', stderr: '' };
      return { kind: 'exit', exitCode: 0, stdout: '[ok] No violation found', stderr: '' };
    },
  });
  assert.equal(failingWitness.status, 'fail');
  assert.equal(failingWitness.outcomes[0]?.blocking, true);
  assert.equal(failingWitness.outcomes[0]?.witnessStatus, 'fail');

  await writeFile(join(worktreeRoot, 'src', 'pay', 'retry.ts'), 'export const retry = 2;\n');

  const driftAndMissingAdv = await runFormalGateChecks({
    worktreeRoot,
    baseSha,
    changedPaths: ['src/pay/retry.ts'],
    env: envNoQuint,
  });
  assert.equal(driftAndMissingAdv.status, 'pass');
  assert.equal(driftAndMissingAdv.outcomes[0]?.blocking, false);
  assert.equal(driftAndMissingAdv.outcomes[0]?.solverStatus, 'inconclusive');
  assert.equal(driftAndMissingAdv.outcomes[0]?.driftStatus, 'drift');
  assert.deepEqual(driftAndMissingAdv.outcomes[0]?.driftedFiles, ['src/pay/retry.ts']);
  assert.match(driftAndMissingAdv.warnings[0] ?? '', /changed since/i);
  assert.match(driftAndMissingAdv.warnings[0] ?? '', /Quint did not run/i);

  const driftReq = await runFormalGateChecks({
    worktreeRoot,
    baseSha,
    changedPaths: ['src/pay/retry.ts'],
    requiredModelChecks: requiredSelector,
    env: envWithQuint,
    typedExecutor: allPassExecutor,
  });
  assert.equal(driftReq.status, 'fail');
  assert.equal(driftReq.outcomes[0]?.blocking, true);
  assert.equal(driftReq.outcomes[0]?.solverStatus, 'pass');
  assert.equal(driftReq.outcomes[0]?.driftStatus, 'drift');

  const missingQuintReq = await runFormalGateChecks({
    worktreeRoot,
    baseSha,
    changedPaths: ['src/pay/retry.ts'],
    requiredModelChecks: requiredSelector,
    env: envNoQuint,
  });
  assert.equal(missingQuintReq.status, 'error');
  assert.equal(missingQuintReq.outcomes[0]?.blocking, true);
  assert.equal(missingQuintReq.outcomes[0]?.solverStatus, 'inconclusive');

  const missingSelector = await runFormalGateChecks({
    worktreeRoot,
    baseSha,
    changedPaths: ['src/ui/button.ts'],
    requiredModelChecks: [{
      source: 'repository',
      id: 'does-not-exist',
      origin: { packId: 'proj', scope: 'project', source: 'proj' },
    }],
    env: envWithQuint,
  });
  assert.equal(missingSelector.status, 'error');
  assert.equal(missingSelector.outcomes[0]?.blocking, true);
  assert.equal(missingSelector.outcomes[0]?.solverStatus, 'error');
  assert.match(missingSelector.outcomes[0]?.detail ?? '', /was not found/i);
});

test('Quint verify timeouts include an Apalache warm-up hint while witness test timeouts stay clean', async (t) => {
  const { root, worktreeRoot } = await fixture(t);
  const git = async (...args: string[]) => inProcessGit(worktreeRoot, args);
  await git('init', '--quiet');
  await git('config', 'user.name', 'Fixture');
  await git('config', 'user.email', 'fixture@example.test');
  await mkdir(join(worktreeRoot, 'src'), { recursive: true });
  await mkdir(join(worktreeRoot, 'formal'), { recursive: true });
  await writeFile(join(worktreeRoot, 'src', 'queue.ts'), 'export const size = 1;\n');
  await writeFile(join(worktreeRoot, 'formal', 'queue.qnt'), 'module Queue {}\n');
  await writeFile(join(worktreeRoot, 'formal', 'queue.broken.qnt'), 'module Queue {}\n');
  await git('add', '.');
  await git('commit', '--quiet', '-m', 'Base');
  const baseSha = (await git('rev-parse', 'HEAD')).trim();
  await writeFile(join(worktreeRoot, 'formal', 'manifest.json'), JSON.stringify({
    specs: [{
      id: 'queue-safe',
      file: 'queue.qnt',
      main: 'Queue',
      invariant: 'bounded',
      witnessTest: 'enqueueWitness',
      bounds: '4',
      coveredFiles: ['src/queue.ts'],
      syncedCommitSha: baseSha,
    }],
  }));

  const externalBin = join(root, 'ext-bin');
  await mkdir(externalBin, { recursive: true });
  await writeFile(join(externalBin, 'quint'), '#!/bin/sh\necho "0.35.0"\n', { mode: 0o755 });
  const envWithQuint = { PATH: externalBin };
  const timeoutOutcome = { kind: 'timeout' as const, stdout: '', stderr: '', timeoutMs: 30_000 };

  const manualPositiveTimeout = await runFormalChecks({
    worktreeRoot,
    formalDirs: ['formal'],
    env: envWithQuint,
    typedExecutor: async () => timeoutOutcome,
  });
  assert.equal(manualPositiveTimeout.status, 'inconclusive');
  assert.match(manualPositiveTimeout.results[0]?.detail ?? '', /Quint verify timed out after 30000 ms/i);
  assert.match(manualPositiveTimeout.results[0]?.detail ?? '', /Apalache/i);
  assert.match(manualPositiveTimeout.results[0]?.detail ?? '', /quint verify/i);
  assert.match(formatFormalReportText(manualPositiveTimeout), /Apalache/i);

  const manualMutantTimeout = await runFormalChecks({
    worktreeRoot,
    formalDirs: ['formal'],
    verifyMutants: true,
    env: envWithQuint,
    typedExecutor: async (_cmd, args) => args[1]?.endsWith('.broken.qnt')
      ? timeoutOutcome
      : { kind: 'exit', exitCode: 0, stdout: '[ok] No violation found', stderr: '' },
  });
  assert.equal(manualMutantTimeout.status, 'inconclusive');
  assert.match(manualMutantTimeout.results[1]?.detail ?? '', /Mutant verify timed out after 30000 ms/i);
  assert.match(manualMutantTimeout.results[1]?.detail ?? '', /Apalache/i);
  assert.match(manualMutantTimeout.results[1]?.detail ?? '', /quint verify/i);

  const gateVerifyTimeout = await runFormalGateChecks({
    worktreeRoot,
    baseSha,
    changedPaths: ['src/queue.ts'],
    env: envWithQuint,
    typedExecutor: async () => timeoutOutcome,
  });
  assert.equal(gateVerifyTimeout.status, 'pass');
  assert.equal(gateVerifyTimeout.outcomes[0]?.solverStatus, 'inconclusive');
  assert.match(gateVerifyTimeout.outcomes[0]?.detail ?? '', /Apalache/i);
  assert.match(gateVerifyTimeout.outcomes[0]?.detail ?? '', /quint verify/i);
  assert.match(gateVerifyTimeout.warnings[0] ?? '', /Apalache/i);
  assert.match(gateVerifyTimeout.warnings[0] ?? '', /quint verify/i);

  const gateWitnessTimeout = await runFormalGateChecks({
    worktreeRoot,
    baseSha,
    changedPaths: ['src/queue.ts'],
    env: envWithQuint,
    typedExecutor: async (_cmd, args) => {
      if (args[0] === 'test') return timeoutOutcome;
      if (args[1]?.endsWith('.broken.qnt')) {
        return { kind: 'exit', exitCode: 1, stdout: '[violation] Found', stderr: '' };
      }
      return { kind: 'exit', exitCode: 0, stdout: '[ok] No violation found', stderr: '' };
    },
  });
  assert.equal(gateWitnessTimeout.status, 'pass');
  assert.equal(gateWitnessTimeout.outcomes[0]?.solverStatus, 'pass');
  assert.equal(gateWitnessTimeout.outcomes[0]?.mutantStatus, 'pass');
  assert.equal(gateWitnessTimeout.outcomes[0]?.witnessStatus, 'inconclusive');
  assert.match(gateWitnessTimeout.outcomes[0]?.detail ?? '', /Witness test enqueueWitness timed out after 30000 ms/i);
  assert.doesNotMatch(gateWitnessTimeout.outcomes[0]?.detail ?? '', /apalache|download/i);
  assert.doesNotMatch(gateWitnessTimeout.warnings[0] ?? '', /apalache|download/i);
});
