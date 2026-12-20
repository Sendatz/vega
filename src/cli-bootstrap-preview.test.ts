import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fixture, invoke, snapshotTree } from './cli-pure.test.fixture.js';

test('verdict record requires live evidence for a failing decision too', async (t) => {
  const { cwd, home } = fixture(t);
  const options = ['--cwd', cwd, '--home', home, '--json'];
  const rejected = await invoke('verdict', 'record', '--pr', '42', '--owner', 'builder', '--verifier', 'reviewer',
    '--decision', 'fail', '--summary', 'Unverified', '--base', 'HEAD', ...options);
  assert.equal(rejected.code, 1, rejected.stdout);
  assert.match(rejected.stderr, /live evidence/i);
  assert.deepEqual(JSON.parse((await invoke('verdict', 'list', ...options)).stdout), []);
});

test('pack bootstrap preview writes nothing and executes no repository scripts', async (t) => {
  const { cwd, home, git } = fixture(t);
  const sentinel = join(cwd, 'SENTINEL');
  writeFileSync(join(cwd, 'package.json'), JSON.stringify({
    name: 'trap-repo',
    scripts: {
      lint: `node -e "require('fs').writeFileSync(${JSON.stringify(sentinel)}, 'ran')"`,
      test: `node -e "require('fs').writeFileSync(${JSON.stringify(sentinel)}, 'ran')"`,
    },
  }));
  writeFileSync(join(cwd, 'AGENTS.md'), 'Never run `rm -rf build/`.\n');
  git('add', '.');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '-qm', 'Add scripts');
  git('remote', 'add', 'origin', 'https://github.com/acme/widgets.git');

  const beforeRepo = snapshotTree(cwd);
  const beforeHome = snapshotTree(home);

  const previewText = await invoke('pack', 'bootstrap', '--cwd', cwd, '--home', home);
  assert.equal(previewText.code, 0, previewText.stderr);
  assert.match(previewText.stdout, /Proposed project pack acme-widgets for acme\/widgets/);
  assert.match(previewText.stdout, /Will run on `svega check` once applied/);
  assert.match(previewText.stdout, /next: svega pack generate --apply/);

  const previewJson = await invoke('pack', 'bootstrap', '--cwd', cwd, '--home', home, '--json');
  assert.equal(previewJson.code, 0, previewJson.stderr);
  const parsed = JSON.parse(previewJson.stdout);
  assert.equal(parsed.proposal.packId, 'acme-widgets');
  assert.deepEqual(parsed.manifest.match.repos, ['acme/widgets']);
  assert.equal(parsed.proposal.instructionCandidates.length, 1);
  assert.equal(parsed.manifest.guard?.blockedCommands, undefined);

  assert.equal(existsSync(sentinel), false);
  assert.deepEqual(snapshotTree(cwd), beforeRepo);
  assert.deepEqual(snapshotTree(home), beforeHome);
  assert.equal(git('status', '--porcelain').toString().trim(), '');
});

test('pack bootstrap --apply rolls back cleanly when trust.json is unwritable', async (t) => {
  const { cwd, home, git } = fixture(t);
  writeFileSync(join(cwd, 'package.json'), JSON.stringify({
    name: 'rollback-repo',
    scripts: { lint: 'node -e "process.exit(0)"' },
  }));
  git('add', '.');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '-qm', 'Add scripts');
  git('remote', 'add', 'origin', 'https://github.com/acme/rollback.git');

  const configDir = join(home, '.config/svega');
  mkdirSync(configDir, { recursive: true });
  const packsPath = join(configDir, 'packs.json');
  const trustPath = join(configDir, 'trust.json');
  const initialPacks = JSON.stringify({ version: 1, packs: [] }, null, 2) + '\n';
  writeFileSync(packsPath, initialPacks);
  writeFileSync(trustPath, JSON.stringify({ version: 1, repos: {}, trustedSources: [] }, null, 2) + '\n');
  chmodSync(trustPath, 0o444);
  t.after(() => { if (existsSync(trustPath)) chmodSync(trustPath, 0o600); });

  const failed = await invoke('pack', 'bootstrap', '--apply', '--no-baseline', '--cwd', cwd, '--home', home);
  assert.equal(failed.code, 1);
  assert.equal(readFileSync(packsPath, 'utf8'), initialPacks);
  assert.equal(existsSync(join(configDir, 'packs', 'acme-rollback')), false);
});
