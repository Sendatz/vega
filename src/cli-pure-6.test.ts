import assert from 'node:assert/strict';

import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';

import { join } from 'node:path';

import { test } from 'node:test';

import { fixture, invoke } from './cli-ext.test.fixture.js';
import { initCommittedGitRepo } from './cli-test-runner.test.fixture.js';

test('generic stack check runs node --check on changed JS files and skips when none changed', async (t) => {
  const { cwd, home } = fixture(t);
  const clean = await invoke('check', '--cwd', cwd, '--home', home);
  assert.equal(clean.code, 0, clean.stderr);
  assert.match(clean.stdout, /js-syntax SKIP — no changed JS files to syntax-check/);

  writeFileSync(join(cwd, 'broken.js'), 'const x = (;\n');
  const failed = await invoke('check', '--cwd', cwd, '--home', home);
  assert.equal(failed.code, 1);
  assert.match(failed.stdout, /js-syntax FAIL/);
  assert.match(failed.stdout, /broken\.js:1/);
});

test('pack promote produces team and org bundles without mutating source pack or config', async (t) => {
  const { cwd, home, root, git } = fixture(t);
  writeFileSync(join(cwd, 'package.json'), JSON.stringify({
    name: 'widgets',
    scripts: process.platform === 'win32'
      ? { lint: 'node -e "process.exit(0)"', test: 'node -e "process.exit(0)"' }
      : { lint: 'true', test: 'true' },
  }));
  mkdirSync(join(cwd, '.github', 'workflows'), { recursive: true });
  writeFileSync(join(cwd, '.github', 'workflows', 'ci.yml'), 'jobs:\n  ci:\n    steps:\n      - run: npm run lint\n');
  git('add', '.');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '-qm', 'Add scripts');
  git('remote', 'add', 'origin', 'https://github.com/acme/widgets.git');

  const applyRes = await invoke('pack', 'bootstrap', '--apply', '--no-baseline', '--cwd', cwd, '--home', home, '--json');
  assert.equal(applyRes.code, 0, applyRes.stderr);
  const { packDir } = JSON.parse(applyRes.stdout);

  const manifestBefore = readFileSync(join(packDir, 'svega-pack.json'));
  const registryBefore = readFileSync(join(home, '.config/svega/packs.json'));
  const trustBefore = readFileSync(join(home, '.config/svega/trust.json'));

  const teamOut = join(root, 'acme-widgets-team.tgz');
  const teamPromote = await invoke('pack', 'promote', 'acme-widgets', '--to', 'team', '--out', teamOut, '--cwd', cwd, '--home', home);
  assert.equal(teamPromote.code, 0, teamPromote.stderr);
  const hashMatch = /sha256:\s+([a-f0-9]{64})/.exec(teamPromote.stdout);
  assert.ok(hashMatch?.[1] !== undefined);
  const teamHash = hashMatch[1];
  assert.equal(readFileSync(`${teamOut}.sha256`, 'utf8').trim(), teamHash);

  const cleanHome = join(root, 'teammate-home');
  mkdirSync(cleanHome);
  const addRes = await invoke('pack', 'add', teamOut, '--sha256', teamHash, '--scope', 'team', '--cwd', cwd, '--home', cleanHome);
  assert.equal(addRes.code, 0, addRes.stderr);
  const trustRes = await invoke('trust', 'add-source', teamOut, '--cwd', cwd, '--home', cleanHome);
  assert.equal(trustRes.code, 0, trustRes.stderr);
  const matchExplain = JSON.parse((await invoke('pack', 'explain', '--cwd', cwd, '--home', cleanHome, '--json')).stdout);
  assert.ok(matchExplain.packs.some((p: { id: string; scope: string }) => p.id === 'acme-widgets-team' && p.scope === 'team'));

  const nonMatchingRepo = join(root, 'other-org-repo');
  initCommittedGitRepo(nonMatchingRepo, {}, 'Init');
  appendFileSync(join(nonMatchingRepo, '.git', 'config'), '[remote "origin"]\n\turl = https://github.com/other/repo.git\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n');
  const nonMatchExplain = JSON.parse((await invoke('pack', 'explain', '--cwd', nonMatchingRepo, '--home', cleanHome, '--json')).stdout);
  assert.equal(nonMatchExplain.packs.some((p: { id: string }) => p.id === 'acme-widgets-team'), false);

  const orgOutDir = join(root, 'org-pack');
  const orgPromote = await invoke('pack', 'promote', 'acme-widgets', '--to', 'org', '--out', orgOutDir, '--cwd', cwd, '--home', home);
  assert.equal(orgPromote.code, 0, orgPromote.stderr);
  assert.match(orgPromote.stdout, /Left in the project pack: checks, tests/);
  const orgManifest = JSON.parse(readFileSync(join(orgOutDir, 'svega-pack.json'), 'utf8'));
  assert.deepEqual(orgManifest.match, { orgs: ['acme'] });
  assert.equal(orgManifest.checks, undefined);
  assert.equal(orgManifest.tests, undefined);

  assert.deepEqual(readFileSync(join(packDir, 'svega-pack.json')), manifestBefore);
  assert.deepEqual(readFileSync(join(home, '.config/svega/packs.json')), registryBefore);
  assert.deepEqual(readFileSync(join(home, '.config/svega/trust.json')), trustBefore);
});
