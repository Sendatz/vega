import assert from 'node:assert/strict';

import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';

import { join } from 'node:path';

import { test } from 'node:test';

import { fixture, invoke, missionPackFixture, writeMissionPack } from './cli-ext.test.fixture.js';
import { initCommittedGitRepo } from './cli-test-runner.test.fixture.js';
import { computeDirectorySha256 } from './core/pack-sources.js';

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

test('pack bootstrap --apply moves bare to bootstrapped, pins, trusts, seeds baseline, does not leak, and stays idempotent', async (t) => {
  const { cwd, home, root, git } = fixture(t);
  const lintStateFile = join(root, 'lint-exit-code');
  writeFileSync(lintStateFile, '0');
  const lintScript = join(root, 'run-lint.cjs');
  if (process.platform === 'win32') {
    writeFileSync(lintScript, `process.exit(Number(require('node:fs').readFileSync(${JSON.stringify(lintStateFile)}, 'utf8')));\n`);
  }
  const scripts = process.platform === 'win32'
    ? { lint: `node "${lintScript}"`, test: 'node -e "process.exit(0)"' }
    : { lint: `test "$(cat '${lintStateFile}')" = 0`, test: 'true' };
  writeFileSync(join(cwd, 'package.json'), JSON.stringify({ name: 'widgets', scripts }));
  writeFileSync(join(cwd, 'AGENTS.md'), 'Never run `rm -rf build/`.\n');
  git('add', '.');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '-qm', 'Add scripts');
  appendFileSync(join(cwd, '.git', 'config'), '[remote "origin"]\n\turl = https://github.com/acme/widgets.git\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n');

  const beforeCtx = JSON.parse((await invoke('context', '--cwd', cwd, '--home', home, '--json')).stdout);
  assert.equal(beforeCtx.readiness.level, 'built-in-only');

  const applied = await invoke('pack', 'bootstrap', '--apply', '--cwd', cwd, '--home', home, '--json');
  assert.equal(applied.code, 0, applied.stderr);
  const applyData = JSON.parse(applied.stdout);
  assert.equal(applyData.applied, true);
  assert.equal(applyData.packId, 'acme-widgets');
  assert.equal(applyData.baseline, 'seeded');
  assert.match(applyData.sha256, /^[a-f0-9]{64}$/);
  assert.equal(applyData.sha256, await computeDirectorySha256(applyData.packDir));

  const validateRes = await invoke('pack', 'validate', applyData.packDir, '--cwd', cwd, '--home', home);
  assert.equal(validateRes.code, 0, validateRes.stderr);

  const registry = JSON.parse(readFileSync(join(home, '.config/svega/packs.json'), 'utf8'));
  assert.equal(registry.packs[0]?.id, 'acme-widgets');
  assert.equal(registry.packs[0]?.sha256, applyData.sha256);

  const trust = JSON.parse(readFileSync(join(home, '.config/svega/trust.json'), 'utf8'));
  assert.ok(trust.trustedSources.includes(applyData.packDir));

  const afterCtx = JSON.parse((await invoke('context', '--cwd', cwd, '--home', home, '--json')).stdout);
  assert.equal(afterCtx.readiness.level, 'custom-configured');

  const checkPass = await invoke('check', '--cwd', cwd, '--home', home, '--json');
  assert.equal(checkPass.code, 0, checkPass.stderr);
  const checkPassData = JSON.parse(checkPass.stdout);
  assert.ok(checkPassData.checks.some((c: { command: string }) => c.command === 'npm run lint'));

  writeFileSync(lintStateFile, '1');
  const checkFail = await invoke('check', '--cwd', cwd, '--home', home, '--json');
  assert.equal(checkFail.code, 1, `${applied.stdout}\n${checkFail.stdout}`);
  writeFileSync(lintStateFile, '0');

  const otherRepo = join(root, 'other-repo');
  initCommittedGitRepo(otherRepo, {}, 'Init');
  appendFileSync(join(otherRepo, '.git', 'config'), '[remote "origin"]\n\turl = https://github.com/other/unrelated.git\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n');
  const otherExplain = JSON.parse((await invoke('pack', 'explain', '--cwd', otherRepo, '--home', home, '--json')).stdout);
  assert.equal(otherExplain.packs.some((p: { id: string }) => p.id === 'acme-widgets'), false);

  const manifestPath = join(applyData.packDir, 'svega-pack.json');
  const firstManifestBytes = readFileSync(manifestPath);
  const firstRegistryBytes = readFileSync(join(home, '.config/svega/packs.json'));

  const secondApply = await invoke('pack', 'bootstrap', '--apply', '--cwd', cwd, '--home', home);
  assert.equal(secondApply.code, 0, secondApply.stderr);
  assert.match(secondApply.stdout, /Nothing to add\./);
  assert.deepEqual(readFileSync(manifestPath), firstManifestBytes);
  assert.deepEqual(readFileSync(join(home, '.config/svega/packs.json')), firstRegistryBytes);

  const edited = JSON.parse(firstManifestBytes.toString('utf8'));
  edited.checks[0].command = 'node -e "process.exit(0)"';
  delete edited.tests.unit;
  writeFileSync(manifestPath, JSON.stringify(edited, null, 2) + '\n');

  const thirdApply = await invoke('pack', 'bootstrap', '--apply', '--no-baseline', '--cwd', cwd, '--home', home, '--json');
  assert.equal(thirdApply.code, 0, thirdApply.stderr);
  const afterThird = JSON.parse(readFileSync(manifestPath, 'utf8'));
  assert.equal(afterThird.checks[0].command, 'node -e "process.exit(0)"');
  assert.equal(afterThird.tests?.unit, undefined);

  const restored = await invoke('pack', 'bootstrap', '--apply', '--no-baseline', '--include', 'test:unit', '--cwd', cwd, '--home', home, '--json');
  assert.equal(restored.code, 0, restored.stderr);
  const afterRestore = JSON.parse(readFileSync(manifestPath, 'utf8'));
  assert.equal(afterRestore.checks[0].command, 'node -e "process.exit(0)"');
  assert.equal(afterRestore.tests?.unit?.command, 'npm test');
});
