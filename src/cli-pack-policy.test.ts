import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fixture, invoke } from './cli-pure.test.fixture.js';

test('pack scaffold can be validated, registered, explained, and evaluated', async (t) => {
  const { cwd, home, root } = fixture(t);
  const options = ['--cwd', cwd, '--home', home, '--json'];
  const directory = join(root, 'pack');
  const scaffold = await invoke('pack', 'init', 'team-rules', '--scope', 'team', '--out', directory, ...options);
  assert.equal(scaffold.code, 0, scaffold.stderr);
  const manifest = join(directory, 'svega-pack.json');
  assert.match(readFileSync(manifest, 'utf8'), /"scope": "team"/);
  writeFileSync(manifest, JSON.stringify({
    version: 1, id: 'team-rules', name: 'Team rules', scope: 'team',
    guard: { protectedPaths: [{ id: 'generated', pattern: '**/generated/**', reason: 'Generated files', suggestedCommand: 'generate' }] },
  }));
  const valid = await invoke('pack', 'validate', directory, ...options);
  assert.equal(valid.code, 0, valid.stderr);
  const added = await invoke('pack', 'add', directory, ...options);
  assert.equal(added.code, 0, added.stderr);
  const explained = await invoke('pack', 'explain', ...options);
  assert.equal(explained.code, 0, explained.stderr);
  assert.match(explained.stdout, /"packId": "team-rules"/);
  const guard = await invoke('pack', 'test-guard', directory, '--write', 'src/generated/file.ts', ...options);
  assert.equal(guard.code, 2, guard.stderr);
  assert.match(guard.stdout, /"ruleId": "generated"/);
});

test('pack test-guard resolves a write from a subdirectory against the Git root', async (t) => {
  const { cwd, home, root } = fixture(t);
  const src = join(cwd, 'src');
  mkdirSync(src);
  const manifest = join(root, 'svega-pack.json');
  writeFileSync(manifest, JSON.stringify({
    version: 1, id: 'team-rules', name: 'Team rules', scope: 'team',
    guard: { protectedPaths: [{ id: 'exact-file', pattern: 'src/generated.ts', matchMode: 'exact', enforce: 'locked',
      reason: 'Generated file', suggestedCommand: 'generate' }] },
  }));
  const preview = (path: string) => invoke('pack', 'test-guard', manifest, '--write', path, '--cwd', src, '--home', home, '--json');
  for (const path of ['generated.ts', join(src, 'generated.ts')]) {
    const result = await preview(path);
    assert.equal(result.code, 2, result.stderr || result.stdout);
    assert.match(result.stdout, /"ruleId": "exact-file"/);
  }
  assert.equal((await preview(join(root, 'outside', 'src', 'generated.ts'))).code, 0);
});

test('repository-local packs cannot override locked organization policy', async (t) => {
  const { cwd, home, root } = fixture(t);
  const options = ['--cwd', cwd, '--home', home, '--json'];
  const policy = join(root, 'organization.json');
  const rule = { id: 'protected-schema', pattern: 'schema.sql', reason: 'Organization policy', suggestedCommand: 'generate', enforce: 'locked' };
  writeFileSync(policy, JSON.stringify({
    version: 1, id: 'org-rules', name: 'Organization rules', scope: 'org', guard: { protectedPaths: [rule] },
  }));
  assert.equal((await invoke('pack', 'add', policy, ...options)).code, 0);
  writeFileSync(join(cwd, 'local-pack.json'), JSON.stringify({
    version: 1, id: 'local-rules', name: 'Local rules', scope: 'org',
    guard: { protectedPaths: [{ ...rule, pattern: 'unrelated.sql' }] },
  }));
  writeFileSync(join(cwd, '.svega.json'), JSON.stringify({ packs: ['local-pack.json'] }));
  const explained = await invoke('pack', 'explain', ...options);
  assert.equal(explained.code, 0, explained.stderr);
  assert.match(explained.stdout, /"pattern": "schema\.sql"/);
  assert.doesNotMatch(explained.stdout, /"pattern": "unrelated\.sql"/);
});

test('pack add checks a supplied release checksum before saving a registration', async (t) => {
  const { cwd, home, root } = fixture(t);
  const options = ['--cwd', cwd, '--home', home, '--json'];
  const source = join(root, 'policy.json');
  const manifest = JSON.stringify({ version: 1, id: 'team-policy', name: 'Team policy', scope: 'team' });
  writeFileSync(source, manifest);
  const rejected = await invoke('pack', 'add', source, '--sha256', '0'.repeat(64), ...options);
  assert.equal(rejected.code, 1);
  assert.match(rejected.stderr, /SHA-256 mismatch/);
  assert.deepEqual(JSON.parse((await invoke('pack', 'list', ...options)).stdout), []);

  const sha256 = createHash('sha256').update(manifest).digest('hex');
  const accepted = await invoke('pack', 'add', source, '--sha256', sha256, ...options);
  assert.equal(accepted.code, 0, accepted.stderr);
  assert.match(accepted.stdout, new RegExp(sha256));
  assert.match((await invoke('pack', '--help')).stdout, /--sha256/);
});

test('pack add --trust refuses remote URLs and in-repo pack paths before resolving', async (t) => {
  const { cwd, home } = fixture(t);
  const remote = await invoke('pack', 'add', 'https://example.com/evil-pack.json', '--trust', '--cwd', cwd, '--home', home);
  assert.equal(remote.code, 1);
  assert.match(remote.stderr, /--trust applies only to local directory or archive packs/);

  const gitRemote = await invoke('pack', 'add', 'git+https://github.com/example/pack.git', '--trust', '--cwd', cwd, '--home', home);
  assert.equal(gitRemote.code, 1);
  assert.match(gitRemote.stderr, /--trust applies only to local directory or archive packs/);

  const inRepoDir = join(cwd, 'local-pack');
  mkdirSync(inRepoDir);
  writeFileSync(join(inRepoDir, 'svega-pack.json'), JSON.stringify({
    schemaVersion: 1,
    id: 'in-repo-pack',
    scope: 'team',
    name: 'In Repo',
  }));
  const inRepoRelative = await invoke('pack', 'add', './local-pack', '--trust', '--cwd', cwd, '--home', home);
  assert.equal(inRepoRelative.code, 1);
  assert.match(inRepoRelative.stderr, /--trust applies only to local external packs outside the repository/);

  const inRepoAbsolute = await invoke('pack', 'add', inRepoDir, '--trust', '--cwd', cwd, '--home', home);
  assert.equal(inRepoAbsolute.code, 1);
  assert.match(inRepoAbsolute.stderr, /--trust applies only to local external packs outside the repository/);
});
