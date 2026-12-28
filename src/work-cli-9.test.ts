import assert from 'node:assert/strict';

import { existsSync, writeFileSync } from 'node:fs';

import { join, delimiter } from 'node:path';

import test from 'node:test';

import { makeFixture } from './work-cli-git.test.fixture.js';

import { makeFakeGhDir } from './work-cli-ext.test.fixture.js';

test('published v0.1 aliases keep working including land merge stack-handoff default without remote side effects', async (t) => {
  const fx = makeFixture(t, { 'app.js': 'export const value = 1;\n' });
  const branch = 'feat/stacked';
  fx.git(fx.repo, 'checkout', '-q', '-b', branch);
  writeFileSync(join(fx.repo, 'app.js'), 'export const value = 2;\n');
  fx.git(fx.repo, 'add', '.');
  fx.git(fx.repo, 'commit', '-q', '-m', 'change value');
  const headSha = fx.git(fx.repo, 'rev-parse', 'HEAD');
  const trunkSha = fx.git(fx.repo, 'rev-parse', 'main');

  const rec = await fx.run([
    'verdict', 'record', '--pr', '42', '--owner', 'ana', '--verifier', 'ben',
    '--decision', 'pass', '--summary', 'looks good', '--evidence', 'ran node', '--base', 'main', '--head', 'HEAD',
  ]);
  assert.equal(rec.code, 0, rec.stderr);

  const ghBin = makeFakeGhDir(fx.root, 'merged', branch, headSha, trunkSha);
  const ghEnv = { ...fx.env, PATH: `${ghBin}${delimiter}${fx.env.PATH ?? ''}` };

  const legacyLandMerge = await fx.run(['land', 'merge', '--pr', '42', '--base', 'main', '--head', 'HEAD', '--trunk', 'main'], { env: ghEnv });
  assert.equal(legacyLandMerge.code, 0, `${legacyLandMerge.stdout}\n${legacyLandMerge.stderr}`);
  assert.equal(existsSync(join(ghBin, 'merged.flag')), false, 'legacy land merge without --mode must default to stack handoff and never call gh pr merge');

  const prStackedMerge = await fx.run(['pr', 'merge', '--pr', '42', '--stacked', '--base', 'main', '--head', 'HEAD', '--trunk', 'main'], { env: ghEnv });
  assert.equal(prStackedMerge.code, 1);
  assert.match(prStackedMerge.stderr, /svega pr check-merge --pr 42 --stacked/);
  assert.equal(existsSync(join(ghBin, 'merged.flag')), false);

  for (const aliasArgs of [
    ['pack', 'list'],
    ['rules', 'list'],
    ['fleet', 'summary'],
    ['parallel-tasks', 'summary'],
    ['verdict', 'list'],
    ['pr', 'list-reviews'],
    ['evolve', 'audit-prose'],
    ['pack', 'find-covered-instructions'],
    ['rules', 'find-covered-instructions'],
    ['scout', '--lens', 'tech-debt', '--dry-run'],
    ['suggest-tasks', '--source', 'maintenance', '--dry-run'],
    ['ticket-harvester', '--dry-run'],
    ['impact-scout', '--dry-run'],
    ['digest'],
    ['run-summary'],
    ['log'],
    ['check-history'],
    ['orchestrators', 'list'],
    ['worker-tools', 'list'],
    ['scope', 'show'],
    ['repositories', 'show'],
    ['extend', 'list'],
    ['extensions', 'list'],
  ]) {
    const res = await fx.run(aliasArgs);
    assert.equal(res.code, 0, `${aliasArgs.join(' ')} failed: ${res.stderr}`);
  }
});
