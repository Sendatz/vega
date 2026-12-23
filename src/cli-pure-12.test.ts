import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, delimiter } from 'node:path';
import { test } from 'node:test';
import { fixture, invoke, invokeWith } from './cli-ext.test.fixture.js';
import { hermeticGitEnv } from './cli-test-runner.test.fixture.js';

test('context --json exposes upgrade status and clears it after svega upgrade --apply', async (t) => {
  const { cwd, home } = fixture(t);
  mkdirSync(join(home, '.claude'));
  const initRes = await invoke('init', '--cwd', cwd, '--home', home);
  assert.equal(initRes.code, 0, initRes.stderr);

  const configPath = join(home, '.config/svega/config.json');
  const config = JSON.parse(readFileSync(configPath, 'utf8'));
  config.lastInitVersion = '0.1.0';
  writeFileSync(configPath, JSON.stringify(config, null, 2) + '\n');

  const before = await invoke('context', '--cwd', cwd, '--home', home, '--json');
  assert.equal(before.code, 0, before.stderr);
  const beforeData = JSON.parse(before.stdout);
  assert.equal(beforeData.upgrade.upToDate, false);
  assert.equal(beforeData.upgrade.next, 'svega upgrade --apply');
  assert.ok(beforeData.upgrade.actions.length > 0);

  const applied = await invoke('upgrade', '--apply', '--cwd', cwd, '--home', home);
  assert.equal(applied.code, 0, applied.stderr);

  const after = await invoke('context', '--cwd', cwd, '--home', home, '--json');
  assert.equal(after.code, 0, after.stderr);
  const afterData = JSON.parse(after.stdout);
  assert.equal(afterData.upgrade.upToDate, true);
  assert.deepEqual(afterData.upgrade.actions, []);
});

test('check-model unions repository formal/ and pack formalDir, disambiguates collisions, supports pack generate --model-hints, and rejects unimplemented requiredModelChecks', async (t) => {
  const { root, cwd, home } = fixture(t);

  const bin = join(root, 'fake-bin');
  mkdirSync(bin, { recursive: true });
  writeFileSync(
    join(bin, 'quint'),
    '#!/bin/sh\necho "[ok] No violation found"\nexit 0\n',
    { mode: 0o755 },
  );
  const env = { ...hermeticGitEnv, PATH: `${bin}${delimiter}${process.env.PATH ?? ''}` };
  const invokeWithEnv = (...cliArgs: string[]) => invokeWith({
    env,
    formalTypedExecutor: async () => ({ kind: 'exit', exitCode: 0, stdout: '[ok] No violation found\n', stderr: '' }),
  }, ...cliArgs);

  mkdirSync(join(cwd, 'formal'), { recursive: true });
  writeFileSync(join(cwd, 'formal', 'repo.qnt'), 'module Repo {}\n');
  writeFileSync(join(cwd, 'formal', 'manifest.json'), JSON.stringify([{
    id: 'shared-id',
    file: 'repo.qnt',
    invariant: 'safe',
    coveredFiles: ['src/repo.ts'],
  }]));

  const packDir = join(root, 'model-pack');
  mkdirSync(join(packDir, 'formal'), { recursive: true });
  writeFileSync(join(packDir, 'formal', 'pack.qnt'), 'module Pack {}\n');
  writeFileSync(join(packDir, 'formal', 'manifest.json'), JSON.stringify([{
    id: 'shared-id',
    file: 'pack.qnt',
    invariant: 'safe',
    coveredFiles: ['src/pack.ts'],
  }, {
    id: 'pack-only',
    file: 'pack.qnt',
    invariant: 'safe',
    coveredFiles: ['src/pack.ts'],
  }]));
  writeFileSync(join(packDir, 'svega-pack.json'), JSON.stringify({
    version: 1,
    id: 'model-pack',
    name: 'Model Pack',
    scope: 'project',
    formalDir: 'formal',
  }));

  const addRes = await invoke('pack', 'register', packDir, '--cwd', cwd, '--home', home);
  assert.equal(addRes.code, 0, addRes.stderr);

  const allRes = await invokeWithEnv('check-model', '--all', '--cwd', cwd, '--home', home, '--json');
  assert.equal(allRes.code, 0, allRes.stderr);
  const allData = JSON.parse(allRes.stdout);
  assert.equal(allData.status, 'pass');
  assert.equal(allData.results.length, 3);
  assert.ok(allData.results.some((r: { readonly file: string }) => r.file.endsWith('repo.qnt')));
  assert.ok(allData.results.some((r: { readonly file: string }) => r.file.endsWith('pack.qnt')));

  const collisionRes = await invokeWithEnv('check-model', '--spec', 'shared-id', '--cwd', cwd, '--home', home);
  assert.equal(collisionRes.code, 1);
  assert.match(collisionRes.stdout + collisionRes.stderr, /Ambiguous Quint spec shared-id/);
  assert.match(collisionRes.stdout + collisionRes.stderr, /--dir .* --spec shared-id/);

  const disambiguated = await invokeWithEnv(
    'check-model', '--dir', join(cwd, 'formal'), '--spec', 'shared-id', '--cwd', cwd, '--home', home, '--json',
  );
  assert.equal(disambiguated.code, 0, disambiguated.stderr);
  assert.equal(JSON.parse(disambiguated.stdout).results.length, 1);

  mkdirSync(join(cwd, 'src', 'jobs'), { recursive: true });
  writeFileSync(
    join(cwd, 'src', 'jobs', 'retry.ts'),
    'export function run(idempotencyKey: string, attemptCount: number) { return retry(idempotencyKey, attemptCount); }\n',
  );
  const hintPreview = await invoke('pack', 'generate', '--model-hints', '--skip-history', '--cwd', cwd, '--home', home, '--json');
  assert.equal(hintPreview.code, 0, hintPreview.stderr);
  const hintData = JSON.parse(hintPreview.stdout);
  assert.ok(hintData.proposal.models);
  assert.equal(hintData.proposal.modelHints.length, 1);
  assert.equal(hintData.proposal.modelHints[0].area, 'src/jobs');
  assert.equal('modelHints' in hintData.manifest, false);

  const reqPackDir = join(root, 'required-pack');
  mkdirSync(reqPackDir, { recursive: true });
  writeFileSync(join(reqPackDir, 'svega-pack.json'), JSON.stringify({
    version: 1,
    minVegaVersion: '0.2.0',
    id: 'required-pack',
    name: 'Required Pack',
    scope: 'project',
    requiredModelChecks: [{ source: 'repository', id: 'shared-id' }],
  }));
  const regReq = await invoke('pack', 'register', reqPackDir, '--cwd', cwd, '--home', home);
  assert.equal(regReq.code, 0, regReq.stderr);

  const checkBlocked = await invokeWithEnv('check', '--cwd', cwd, '--home', home);
  assert.equal(checkBlocked.code, 1);
  assert.match(checkBlocked.stdout + checkBlocked.stderr, /model:shared-id \(required\) BLOCK/);

  const formalRes = await invokeWithEnv('check-model', '--all', '--cwd', cwd, '--home', home, '--json');
  assert.equal(formalRes.code, 0, formalRes.stderr);
  assert.equal(JSON.parse(formalRes.stdout).status, 'pass');
});
