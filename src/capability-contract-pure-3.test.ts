import assert from 'node:assert/strict';
import { mkdirSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { fixture, writePack } from './capability-contract.test.fixture.js';
import type { FormalTypedExecutor } from './runners/formal.js';

test('verify checks trust for the pack environment before running an approved command', async (t) => {
  const { root, repo, run } = fixture(t);
  const pack = writePack(root, { verify: { env: { FIXTURE_MARKER: 'pack environment' } } });
  writeFileSync(join(repo, '.svega.json'), JSON.stringify({ verify: { command: 'printf "%s" "$FIXTURE_MARKER"' } }));
  await run(['pack', 'add', pack]);
  await run(['trust', 'approve']);

  assert.match(await run(['verify', '--dry-run', '--json']), /"status": "dry-run"/);
  assert.match(await run(['verify', '--json'], 1), /trust approval/);
  await run(['trust', 'add-source', pack]);
  assert.match(await run(['verify', '--json']), /"stdout": "pack environment"/);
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
  const formalTypedExecutor: FormalTypedExecutor = async (_cmd, args, opts) => {
    const ok = args[0] === 'verify'
      && args[1] !== undefined
      && statSync(resolve(opts.cwd, args[1]), { throwIfNoEntry: false })?.isFile() === true;
    return { kind: 'exit', exitCode: ok ? 0 : 1, stdout: '', stderr: '' };
  };
  await run(['pack', 'add', pack]);

  const clean = await run(['formal', '--all', '--json'], 0, { env, formalTypedExecutor });
  assert.match(clean, /"status": "pass"/);
  assert.match(clean, /"id": "core-invariant"/);
  writeFileSync(file, 'changed\n');
  git('add', '.');
  git('commit', '-qm', 'Change covered file');
  const drift = await run(['formal', '--all'], 1, { env, formalTypedExecutor });
  assert.match(drift, /Quint drift/);
  assert.match(drift, /core-invariant drift/);
  assert.match(drift, /Drifted files core\.txt/);
  assert.equal(readdirSync(cache).some((name) => name.startsWith('quint-')), false);
  assert.equal(git('status', '--porcelain', '--ignored'), '');
});
