import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { runCli } from './cli-main.js';
import { fixture, invoke } from './cli-ext.test.fixture.js';

test('plain naming core: pack migrate normalizes prerelease aliases idempotently, promote emits minVegaVersion 0.2.0, status shows shared-rules-locked & fleet summary, and SessionStart handles untrusted packs', async (t) => {
  const { cwd, home, root, git } = fixture(t);
  git('remote', 'add', 'origin', 'https://github.com/acme/naming-demo.git');
  writeFileSync(join(cwd, 'package.json'), JSON.stringify({
    name: 'naming-demo',
    bin: { demo: './bin/demo.js' },
    scripts: { lint: 'node -e "process.exit(0)"' },
  }));
  mkdirSync(join(cwd, 'bin'), { recursive: true });
  writeFileSync(join(cwd, 'bin', 'demo.js'), '#!/usr/bin/env node\nconsole.log("ok");\n');
  git('add', '.');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '-qm', 'init');

  const prereleaseDir = join(root, 'prerelease-pack');
  mkdirSync(prereleaseDir, { recursive: true });
  const prereleaseManifestPath = join(prereleaseDir, 'svega-pack.json');
  writeFileSync(prereleaseManifestPath, JSON.stringify({
    version: 1,
    id: 'acme-prerelease',
    name: 'Acme Prerelease',
    scope: 'project',
    match: { repos: ['acme/naming-demo'] },
    guard: {
      requireLandingVerdict: { enabled: true, enforce: 'locked', branches: ['main'] },
      patternChecks: [{ id: 'no-eval', pattern: 'eval(', reason: 'Avoid eval', enforce: 'locked' }],
    },
    verify: {
      surfaces: [{ kind: 'cli', launch: 'node ./bin/demo.js', smoke: 'node ./bin/demo.js --help' }],
    },
  }, null, 2) + '\n');

  assert.equal((await invoke('pack', 'add', prereleaseDir, '--cwd', cwd, '--home', home)).code, 0);

  const migrateApply = await invoke('pack', 'migrate', 'acme-prerelease', '--apply', '--cwd', cwd, '--home', home, '--json');
  assert.equal(migrateApply.code, 0, migrateApply.stderr);
  const migratedData = JSON.parse(migrateApply.stdout);
  assert.equal(migratedData.changed, true);
  assert.equal(migratedData.applied, true);
  const onDisk = JSON.parse(readFileSync(prereleaseManifestPath, 'utf8'));
  assert.deepEqual(onDisk.guard, { requirePassingReview: { enabled: true, enforce: 'locked', branches: ['main'] } });
  assert.deepEqual(onDisk.filePatternChecks, [{ id: 'no-eval', pattern: 'eval(', reason: 'Avoid eval', enforce: 'locked' }]);
  assert.deepEqual(onDisk.verify, {
    targets: [{ kind: 'cli', startCommand: 'node ./bin/demo.js', checkInstructions: 'node ./bin/demo.js --help' }],
  });

  const beforeSecondMigrate = readFileSync(prereleaseManifestPath, 'utf8');
  const migrateAgain = await invoke('pack', 'migrate', 'acme-prerelease', '--apply', '--cwd', cwd, '--home', home, '--json');
  assert.equal(migrateAgain.code, 0, migrateAgain.stderr);
  assert.equal(JSON.parse(migrateAgain.stdout).changed, false);
  assert.equal(readFileSync(prereleaseManifestPath, 'utf8'), beforeSecondMigrate);

  const promotedDir = join(root, 'promoted-org');
  const promoteRes = await invoke('pack', 'promote', 'acme-prerelease', '--to', 'org', '--out', promotedDir, '--cwd', cwd, '--home', home);
  assert.equal(promoteRes.code, 0, promoteRes.stderr);
  const promotedManifest = JSON.parse(readFileSync(join(promotedDir, 'svega-pack.json'), 'utf8'));
  assert.equal(promotedManifest.minVegaVersion, '0.2.0');
  assert.equal(promotedManifest.filePatternChecks?.[0]?.id, 'no-eval');
  assert.equal(promotedManifest.guard?.requirePassingReview?.enabled, true);

  assert.equal((await invoke('pack', 'remove', 'acme-prerelease', '--cwd', cwd, '--home', home)).code, 0);
  assert.equal((await invoke('pack', 'add', promotedDir, '--cwd', cwd, '--home', home)).code, 0);

  const lockedStatus = await invoke('status', '--cwd', cwd, '--home', home);
  assert.equal(lockedStatus.code, 0, lockedStatus.stderr);
  assert.match(lockedStatus.stdout, /Check setup\s+Includes shared rules that cannot be overridden/);
  const lockedJson = JSON.parse((await invoke('status', '--cwd', cwd, '--home', home, '--json')).stdout);
  assert.equal(lockedJson.readiness.level, 'shared-rules-locked');

  assert.equal((await invoke('fleet', 'add', '--id', 'item-1', '--title', 'Legacy task', '--branch', 'feat/legacy', '--owner', 'dev', '--cwd', cwd, '--home', home)).code, 0);
  const statusWithFleet = await invoke('status', '--cwd', cwd, '--home', home, '--json');
  assert.equal(statusWithFleet.code, 0, statusWithFleet.stderr);
  assert.equal(JSON.parse(statusWithFleet.stdout).next, 'svega parallel-tasks summary');

  const untrustedHome = join(root, 'untrusted-home');
  mkdirSync(untrustedHome, { recursive: true });
  const untrustedPackDir = join(root, 'untrusted-check-pack');
  mkdirSync(untrustedPackDir, { recursive: true });
  writeFileSync(join(untrustedPackDir, 'svega-pack.json'), JSON.stringify({
    version: 1,
    id: 'untrusted-check',
    name: 'Untrusted Check',
    scope: 'team',
    checks: [{ id: 'lint', command: 'npm run lint' }],
  }));
  assert.equal((await invoke('pack', 'add', untrustedPackDir, '--cwd', cwd, '--home', untrustedHome)).code, 0);

  let trustStdout = '';
  const trustCode = await runCli(['hook', 'session-start', 'claude', '--cwd', cwd, '--home', untrustedHome], {
    cwd,
    env: { PATH: process.env.PATH, HOME: untrustedHome },
    stdin: (async function* () { yield '{}'; })(),
    stdout: (data) => { trustStdout += data; },
    stderr: () => {},
  });
  assert.equal(trustCode, 0);
  assert.deepEqual(JSON.parse(trustStdout), {
    hookSpecificOutput: {
      hookEventName: 'SessionStart',
      additionalContext: 'Project commands await approval. Run svega trust status.',
    },
  });
});
