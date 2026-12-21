import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { cliVersion } from './cli-main.js';
import { fixture, invoke, snapshotTree } from './cli-ext.test.fixture.js';

test('init and pack bootstrap record version provenance, and upgrade migrates v0.1.0 -> v0.2.0 safely and idempotently', async (t) => {
  const { cwd, home, git } = fixture(t);
  git('remote', 'add', 'origin', 'https://github.com/acme/demo-cli.git');
  writeFileSync(join(cwd, 'package.json'), JSON.stringify({
    name: '@acme/demo-cli',
    version: '1.0.0',
    bin: { 'demo-cli': './bin/demo.js' },
    scripts: { test: 'node -e "process.exit(0)"' },
  }, null, 2) + '\n');
  mkdirSync(join(cwd, 'bin'), { recursive: true });
  writeFileSync(join(cwd, 'bin', 'demo.js'), '#!/usr/bin/env node\nprocess.exit(0);\n');
  git('add', '.');
  git('-c', 'user.name=Svega', '-c', 'user.email=svega@example.test', 'commit', '-m', 'Add CLI package');

  mkdirSync(join(home, '.claude'));
  const initRes = await invoke('init', '--cwd', cwd, '--home', home);
  assert.equal(initRes.code, 0, initRes.stderr);
  const configPath = join(home, '.config', 'svega', 'config.json');
  const initialConfig = JSON.parse(readFileSync(configPath, 'utf8'));
  assert.equal(initialConfig.lastInitVersion, cliVersion());

  const bootRes = await invoke('pack', 'bootstrap', '--apply', '--no-baseline', '--cwd', cwd, '--home', home);
  assert.equal(bootRes.code, 0, bootRes.stderr);
  const bootStatePath = join(home, '.config', 'svega', 'bootstrap', 'acme-demo-cli.json');
  const bootState = JSON.parse(readFileSync(bootStatePath, 'utf8'));
  assert.equal(bootState.bootstrapVersion, cliVersion());

  writeFileSync(configPath, JSON.stringify({ ...initialConfig, lastInitVersion: '0.1.0' }, null, 2) + '\n');
  const claudeSettingsPath = join(home, '.claude', 'settings.json');
  writeFileSync(claudeSettingsPath, JSON.stringify({
    hooks: {
      PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'svega hook claude' }] }],
    },
  }, null, 2) + '\n');

  const packDir = join(home, '.config', 'svega', 'packs', 'acme-demo-cli');
  const packManifestPath = join(packDir, 'svega-pack.json');
  writeFileSync(packManifestPath, JSON.stringify({
    version: 1,
    id: 'acme-demo-cli',
    name: 'Acme Demo CLI',
    scope: 'project',
    guard: {
      patternChecks: [{ id: 'custom-manual-rule', pattern: 'FORBIDDEN_TOKEN', reason: 'Manual edit to preserve' }],
    },
    tests: {
      unit: { command: 'npm test -- --custom-manual-flag' },
    },
  }, null, 2) + '\n');
  assert.equal((await invoke('pack', 'sync', '--force', '--cwd', cwd, '--home', home)).code, 0);
  writeFileSync(bootStatePath, JSON.stringify({ version: 1, packId: 'acme-demo-cli', applied: {} }, null, 2) + '\n');

  const doctorRes = await invoke('doctor', '--cwd', cwd, '--home', home);
  assert.equal(doctorRes.code, 0, doctorRes.stderr);
  assert.match(doctorRes.stdout, /WARN upgrade .*svega upgrade/);

  const statusRes = await invoke('status', '--cwd', cwd, '--home', home);
  assert.equal(statusRes.code, 0, statusRes.stderr);
  assert.match(statusRes.stdout, /Upgrade\s+\d+ updates? available for v.*svega upgrade --apply/);
  const statusJson = await invoke('status', '--cwd', cwd, '--home', home, '--json');
  assert.equal(JSON.parse(statusJson.stdout).upgrade.upToDate, false);

  const beforePreviewHome = snapshotTree(home);
  const previewRes = await invoke('upgrade', '--cwd', cwd, '--home', home, '--json');
  assert.equal(previewRes.code, 0, previewRes.stderr);
  const plan = JSON.parse(previewRes.stdout);
  assert.equal(plan.upToDate, false);
  const codes = new Set((plan.findings as { code: string }[]).map((f) => f.code));
  assert.ok(codes.has('init-version-drift'));
  assert.ok(codes.has('harnesses-outdated'));
  assert.ok(codes.has('pack-missing-match'));
  assert.ok(codes.has('pack-bootstrap-drift'));
  assert.deepEqual(snapshotTree(home), beforePreviewHome);

  const trustPath = join(home, '.config', 'svega', 'trust.json');
  const trustBefore = readFileSync(trustPath, 'utf8');

  const applyRes = await invoke('upgrade', '--apply', '--cwd', cwd, '--home', home);
  assert.equal(applyRes.code, 0, applyRes.stderr);
  assert.equal(git('status', '--porcelain').toString().trim(), '');
  assert.equal(readFileSync(trustPath, 'utf8'), trustBefore);

  const updatedConfig = JSON.parse(readFileSync(configPath, 'utf8'));
  assert.equal(updatedConfig.lastInitVersion, cliVersion());

  const updatedClaude = JSON.parse(readFileSync(claudeSettingsPath, 'utf8'));
  assert.ok(Array.isArray(updatedClaude.hooks.SessionStart));
  assert.ok(updatedClaude.hooks.SessionStart.some((entry: { hooks?: { command?: string }[] }) =>
    entry.hooks?.[0]?.command?.includes('hook session-start claude')));

  const updatedManifest = JSON.parse(readFileSync(packManifestPath, 'utf8'));
  assert.deepEqual(updatedManifest.match, { repos: ['acme/demo-cli'] });
  assert.equal(updatedManifest.tests.unit.command, 'npm test -- --custom-manual-flag');
  assert.equal(updatedManifest.filePatternChecks[0].id, 'custom-manual-rule');
  assert.equal(updatedManifest.guard, undefined);
  assert.ok(updatedManifest.verify?.targets?.some((s: { kind: string }) => s.kind === 'cli'));

  const updatedBootState = JSON.parse(readFileSync(bootStatePath, 'utf8'));
  assert.equal(updatedBootState.bootstrapVersion, cliVersion());

  const explainRes = await invoke('pack', 'explain', '--cwd', cwd, '--home', home);
  assert.equal(explainRes.code, 0, explainRes.stderr);

  const secondPreview = await invoke('upgrade', '--cwd', cwd, '--home', home, '--json');
  assert.equal(secondPreview.code, 0, secondPreview.stderr);
  assert.equal(JSON.parse(secondPreview.stdout).upToDate, true);
  const secondText = await invoke('upgrade', '--cwd', cwd, '--home', home);
  assert.match(secondText.stdout, /Nothing to upgrade/);
});
