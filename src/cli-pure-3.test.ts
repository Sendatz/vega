import assert from 'node:assert/strict';

import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';

import { join } from 'node:path';

import { test } from 'node:test';

import { fixture, invoke, missionPackFixture, writeMissionPack } from './cli-ext.test.fixture.js';
import { bundlePolicyPack } from './core/pack-sources.js';

test('re-running init routes only to currently detected harnesses', async (t) => {
  const { cwd, home } = fixture(t);
  mkdirSync(join(home, '.claude'));
  mkdirSync(join(home, '.codex'));
  const options = ['--cwd', cwd, '--home', home, '--json'];
  assert.equal((await invoke('init', ...options)).code, 0);
  rmSync(join(home, '.codex'), { recursive: true });
  const refreshed = await invoke('init', ...options);
  assert.equal(refreshed.code, 0, refreshed.stderr);
  const agents = readFileSync(join(home, '.config/svega/agents.json'), 'utf8');
  assert.match(agents, /"harness": "claude"/);
  assert.doesNotMatch(agents, /"harness": "codex"/);
});

test('mission prepare reads procedures from a repository-local pack bundle', async (t) => {
  const { cwd, root, commit, prepare } = missionPackFixture(t);
  const pack = join(root, 'bundle-source');
  writeMissionPack(pack, 'STYLE.md');
  writeFileSync(join(pack, 'STYLE.md'), 'Follow the archived convention.\n');
  await bundlePolicyPack(pack, join(cwd, 'policy.tgz'));
  writeFileSync(join(cwd, '.svega.json'), JSON.stringify({ packs: ['./policy.tgz'] }));
  commit();

  const job = await prepare();
  for (const prompt of [job.builderPrompt, job.verifierPrompt]) {
    assert.match(prompt, /Follow the archived convention/);
  }
});
