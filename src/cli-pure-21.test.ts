import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fixture, invoke } from './cli-ext.test.fixture.js';
import { tryExecGitSyncInProcess } from './core/git.js';
import { computeDirectorySha256 } from './core/pack-sources.js';

test('upgrade and pack migrate protect in-repo packs from any cwd, follow symlinked pack dirs, and isolate --all-packs', async (t) => {
  const { cwd: repoA, home, root, git: gitA } = fixture(t);
  gitA('config', 'user.email', 'test@example.com');
  gitA('config', 'user.name', 'Test User');
  gitA('remote', 'add', 'origin', 'https://github.com/acme/repo-a.git');
  const inRepoPack = join(repoA, 'packs', 'inrepo-a');
  mkdirSync(inRepoPack, { recursive: true });
  writeFileSync(join(inRepoPack, 'svega-pack.json'), JSON.stringify({
    version: 1, id: 'inrepo-a', name: 'In-repo A', scope: 'project',
  }, null, 2) + '\n');
  gitA('add', '.');
  gitA('commit', '-m', 'add in-repo pack');

  const outside = join(root, 'outside');
  mkdirSync(outside, { recursive: true });
  const repoB = join(root, 'repo-b');
  mkdirSync(repoB, { recursive: true });
  const gitEnvB = { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_ATTR_NOSYSTEM: '1', HOME: home };
  const gitB = (...args: string[]) => (
    tryExecGitSyncInProcess(repoB, args, gitEnvB)
    ?? execFileSync('git', args, { cwd: repoB, env: gitEnvB, stdio: 'pipe', encoding: 'utf8' })
  );
  gitB('init', '-b', 'main');
  gitB('config', 'user.email', 'test@example.com');
  gitB('config', 'user.name', 'Test User');
  gitB('remote', 'add', 'origin', 'https://github.com/acme/repo-b.git');
  writeFileSync(join(repoB, 'package.json'), JSON.stringify({ name: 'repo-b', bin: './cli.js' }) + '\n');
  gitB('add', '.');
  gitB('commit', '-m', 'init repo-b');

  assert.equal((await invoke('pack', 'add', './packs/inrepo-a', '--cwd', repoA, '--home', home)).code, 0);
  const beforeInRepo = readFileSync(join(inRepoPack, 'svega-pack.json'), 'utf8');

  const extPack = join(root, 'ext-proj');
  mkdirSync(extPack, { recursive: true });
  writeFileSync(join(extPack, 'svega-pack.json'), JSON.stringify({
    version: 1, id: 'ext-proj', name: 'External project pack', scope: 'project',
  }, null, 2) + '\n');
  assert.equal((await invoke('pack', 'add', extPack, '--cwd', outside, '--home', home)).code, 0);
  const symExtPack = join(root, 'sym-ext-pack');
  symlinkSync(extPack, symExtPack);

  const badPack = join(root, 'bad-pack');
  mkdirSync(badPack, { recursive: true });
  writeFileSync(join(badPack, 'svega-pack.json'), JSON.stringify({
    version: 1, id: 'bad-pack', name: 'Bad pack', scope: 'team',
  }, null, 2) + '\n');
  assert.equal((await invoke('pack', 'add', badPack, '--cwd', outside, '--home', home)).code, 0);
  writeFileSync(join(badPack, 'svega-pack.json'), JSON.stringify({
    version: 0, id: 'bad-pack', name: 'Bad pack', scope: 'team',
  }, null, 2) + '\n');
  const regPath = join(home, '.config', 'svega', 'packs.json');
  const regRaw = JSON.parse(readFileSync(regPath, 'utf8'));
  const badEntry = regRaw.packs.find((p: { id: string }) => p.id === 'bad-pack');
  badEntry.sha256 = await computeDirectorySha256(badPack);
  writeFileSync(regPath, JSON.stringify(regRaw, null, 2) + '\n');

  const upOut = await invoke('upgrade', '--apply', '--all-packs', '--cwd', outside, '--home', home, '--json');
  assert.equal(upOut.code, 1);
  const upOutJson = JSON.parse(upOut.stdout);
  assert.ok(upOutJson.skipped.some((s: { target: string }) => s.target === 'inrepo-a'));
  assert.ok(upOutJson.skipped.some((s: { target: string }) => s.target === 'bad-pack'));
  assert.equal(readFileSync(join(inRepoPack, 'svega-pack.json'), 'utf8'), beforeInRepo);
  assert.equal(gitA('status', '--porcelain').toString().trim(), '');

  const upRepoB = await invoke('upgrade', '--apply', '--all-packs', '--cwd', repoB, '--home', home, '--json');
  assert.equal(upRepoB.code, 1);
  assert.equal(readFileSync(join(inRepoPack, 'svega-pack.json'), 'utf8'), beforeInRepo);
  const extAfterRepoB = JSON.parse(readFileSync(join(extPack, 'svega-pack.json'), 'utf8'));
  assert.equal(extAfterRepoB.match, undefined);

  assert.equal((await invoke('pack', 'migrate', 'inrepo-a', '--apply', '--match-repo', 'acme/repo-a', '--cwd', outside, '--home', home)).code, 1);
  assert.equal((await invoke('pack', 'migrate', inRepoPack, '--apply', '--match-repo', 'acme/repo-a', '--cwd', outside, '--home', home)).code, 1);
  assert.equal(readFileSync(join(inRepoPack, 'svega-pack.json'), 'utf8'), beforeInRepo);

  const symPreview = await invoke('pack', 'migrate', symExtPack, '--match-repo', 'acme/ext-proj', '--cwd', outside, '--home', home, '--json');
  assert.equal(symPreview.code, 0, symPreview.stderr);
  assert.equal(JSON.parse(symPreview.stdout).packId, 'ext-proj');
});
