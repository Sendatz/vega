import assert from 'node:assert/strict';

import { writeFileSync } from 'node:fs';

import { join } from 'node:path';

import { test } from 'node:test';

import { missionPackFixture, writeMissionPack } from './cli-ext.test.fixture.js';

test('mission prepare selects procedures from the committed pack manifest', async (t) => {
  const { cwd, commit, prepare } = missionPackFixture(t);
  const pack = join(cwd, 'policy');
  writeFileSync(join(cwd, '.svega.json'), JSON.stringify({ packs: ['./policy'] }));
  writeMissionPack(pack, 'STYLE.md');
  writeFileSync(join(pack, 'STYLE.md'), 'Document changes to the interface.\n');
  writeFileSync(join(pack, 'OTHER.md'), 'Apply the alternate convention.\n');
  const base = commit();
  writeMissionPack(pack, 'OTHER.md');

  const job = await prepare('--base', base);
  for (const prompt of [job.builderPrompt, job.verifierPrompt]) {
    assert.match(prompt, /Document changes to the interface/);
    assert.ok(prompt.includes(join(job.worktreePath, 'policy/STYLE.md')));
    assert.doesNotMatch(prompt, /Apply the alternate convention/);
  }
});
