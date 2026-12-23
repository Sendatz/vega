import assert from 'node:assert/strict';
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fixture, invoke } from './cli-ext.test.fixture.js';
import { checkOutLinkCommit } from './cli-test-runner.test.fixture.js';
import type { PreparedMissionRun } from './runners/mission.js';

test('mission prepare reads repository-local pack procedures from the job worktree', async (t) => {
  const { cwd, home, root, git } = fixture(t);
  mkdirSync(join(home, '.claude'));
  mkdirSync(join(home, '.codex'));
  const checkoutPack = join(cwd, 'policy');
  const outsidePack = join(root, 'outside');
  mkdirSync(outsidePack);
  writeFileSync(join(outsidePack, 'STYLE.md'), 'External file content.\n');
  writeFileSync(join(cwd, '.svega.json'), JSON.stringify({ packs: ['./policy'] }));
  symlinkSync(outsidePack, checkoutPack, 'dir');
  git('add', '.svega.json', 'policy');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.test', '-c', 'commit.gpgsign=false',
    '-c', 'core.hooksPath=/dev/null', 'commit', '-qm', 'Link the policy folder');
  const redirectedBase = git('rev-parse', 'HEAD').toString().trim();

  rmSync(checkoutPack);
  mkdirSync(checkoutPack);
  writeFileSync(join(checkoutPack, 'svega-pack.json'), JSON.stringify({
    version: 1, id: 'local-procedures', name: 'Local procedures', scope: 'project',
    conventions: [{ id: 'local-style', path: '${packDir}/STYLE.md', stage: 'any' }],
  }));
  writeFileSync(join(checkoutPack, 'STYLE.md'), 'Document changes to the interface.\n');
  git('add', 'policy');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.test', '-c', 'commit.gpgsign=false',
    '-c', 'core.hooksPath=/dev/null', 'commit', '-qm', 'Add the policy pack');
  writeFileSync(join(checkoutPack, 'STYLE.md'), 'Uncommitted source convention.\n');

  const args = ['mission', 'prepare', '--prompt', 'Review the project', '--cwd', cwd, '--home', home, '--json'];
  const prepared = await invoke(...args);
  assert.equal(prepared.code, 0, prepared.stderr);
  const { jobs: [job] }: PreparedMissionRun = JSON.parse(prepared.stdout);
  assert.ok(job);
  for (const prompt of [job.builderPrompt, job.verifierPrompt]) {
    assert.match(prompt, /Document changes to the interface/);
    assert.ok(prompt.includes(join(job.worktreePath, 'policy/STYLE.md')));
    assert.doesNotMatch(prompt, /Uncommitted source convention/);
  }

  const linkedCheckout = join(root, 'linked');
  if (process.platform === 'win32') {
    checkOutLinkCommit(cwd, linkedCheckout, 'linked', redirectedBase);
    writeFileSync(join(linkedCheckout, '.svega.json'), JSON.stringify({ packs: ['./policy'] }));
    writeFileSync(join(linkedCheckout, 'policy'), outsidePack.replaceAll('\\', '/'));
  }
  const redirected = await invoke(...args, '--base', redirectedBase, ...(process.platform === 'win32' ? ['--worktree', linkedCheckout] : []));
  assert.equal(redirected.code, 1);
  assert.match(redirected.stderr, /In-repo pack source must stay inside the worktree/);
  assert.doesNotMatch(redirected.stdout, /External file content|Uncommitted source convention/);
});
