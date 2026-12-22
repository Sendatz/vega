import assert from 'node:assert/strict';

import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';

import { join } from 'node:path';

import { test } from 'node:test';

import { fixture, writePack } from './capability-contract.test.fixture.js';

test('a custom test mode checks its env file before spawn and supports isolation and scrubbing', async (t) => {
  const { root, repo, cache, git, run } = fixture(t);
  const marker = join(root, 'spawned');
  const probe = join(repo, 'probe.cjs');
  const file = join(repo, 'test file.txt');
  writeFileSync(probe, `
    require('node:fs').writeFileSync(${JSON.stringify(marker)}, '');
    process.stdout.write(JSON.stringify([process.argv[2], process.argv[3], process.env.FIXTURE_TOKEN ?? 'scrubbed']));
  `);
  const command = `"${process.execPath}" "\${packDir}/probe.cjs"`;
  writeFileSync(join(repo, '.svega.json'), JSON.stringify({ tests: { 'migration-check': {
    command: `${command} default`, isolatedCommand: `${command} isolated`,
    scrubEnv: ['FIXTURE_TOKEN'], requireEnvFile: { path: '.env.test', equals: { MODE: 'test' } },
    readOnlyWorktree: true,
  } } }));
  writeFileSync(file, '');
  const envFile = join(repo, '.env.test');
  writeFileSync(envFile, 'MODE=production\n');
  const args = ['test', '--mode', 'migration-check', '--file', file];
  const env = { FIXTURE_TOKEN: 'secret-value' };

  await run(['trust', 'approve']);
  assert.match(await run([...args, '--isolated', '--json'], 1, { env }), /does not match the required value/);
  assert.equal(existsSync(marker), false);
  assert.equal(existsSync(cache), false);

  writeFileSync(envFile, 'MODE=test\n');
  git('add', '.');
  git('commit', '-qm', 'Configure test mode');
  const preview = await run([...args, '--isolated', '--dry-run'], 0, { env });
  assert.ok(preview.includes(`${probe}" isolated '${file}'`));
  assert.match(preview, /Scrub.*FIXTURE_TOKEN/i);
  assert.doesNotMatch(preview, /secret-value/);
  assert.equal(existsSync(marker), false);
  assert.ok((await run(args, 0, { env })).includes(JSON.stringify(['default', file, 'scrubbed'])));
  assert.ok((await run([...args, '--isolated'], 0, { env })).includes(JSON.stringify(['isolated', file, 'scrubbed'])));
  assert.equal(existsSync(marker), true);
  assert.deepEqual(readdirSync(cache), []);
  assert.equal(git('status', '--porcelain', '--ignored'), '');
});

test('formal reads a pack array manifest and fails on drift since the synced commit', async (t) => {
  const { root, repo, cache, git, run } = fixture(t);
  const file = join(repo, 'core.txt');
  writeFileSync(file, 'original\n');
  git('add', '.');
  git('commit', '-qm', 'Add covered file');
  const pack = writePack(root, { formalDir: './formal' });
  const formal = join(pack, 'formal');
  mkdirSync(formal);
  writeFileSync(join(formal, 'model.qnt'), 'module model {}\n');
  writeFileSync(join(formal, 'manifest.json'), JSON.stringify([{
    id: 'core-invariant', file: './model.qnt', invariant: 'safe', coveredFiles: ['core.txt'], syncedCommitSha: git('rev-parse', 'HEAD'),
  }]));
  const bin = join(root, 'bin');
  mkdirSync(bin);
  writeFileSync(join(bin, 'quint'), '#!/bin/sh\n[ "$1" = verify ] && [ -f "$2" ]\n', { mode: 0o700 });
  const env = { PATH: `${bin}:${process.env.PATH ?? ''}` };
  await run(['pack', 'add', pack]);

  const clean = await run(['formal', '--all', '--json'], 0, { env });
  assert.match(clean, /"status": "pass"/);
  assert.match(clean, /"id": "core-invariant"/);
  writeFileSync(file, 'changed\n');
  git('commit', '-qam', 'Change covered file');
  const drift = await run(['formal', '--all'], 1, { env });
  assert.match(drift, /Quint drift/);
  assert.match(drift, /core-invariant drift/);
  assert.match(drift, /Drifted files core\.txt/);
  assert.equal(readdirSync(cache).some((name) => name.startsWith('quint-')), false);
  assert.equal(git('status', '--porcelain', '--ignored'), '');
});
