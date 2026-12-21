import assert from 'node:assert/strict';

import { readFileSync, writeFileSync } from 'node:fs';

import { join } from 'node:path';

import { test } from 'node:test';

import { computeDirectorySha256 } from './core/pack-sources.js';

import { fixture, invoke } from './cli-ext.test.fixture.js';

test('pack add-rule appends canonical filePatternChecks, auto-repins SHA-256, and blocks diffs without Repository Trust', async (t) => {
  const { cwd, home, git } = fixture(t);
  writeFileSync(join(cwd, 'app.js'), 'export const ok = 1;\n');
  git('add', '.');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '-qm', 'Initial JS');
  git('remote', 'add', 'origin', 'https://github.com/acme/web.git');

  const packDir = join(home, '.config/svega/packs/acme-web');
  const initRes = await invoke('pack', 'init', 'acme-web', '--scope', 'project', '--cwd', cwd, '--home', home);
  assert.equal(initRes.code, 0, initRes.stderr);
  const addPackRes = await invoke('pack', 'add', packDir, '--cwd', cwd, '--home', home);
  assert.equal(addPackRes.code, 0, addPackRes.stderr);

  const addRuleRes = await invoke(
    'pack', 'add-rule', 'acme-web',
    '--id', 'no-urlsearchparams',
    '--pattern', 'URLSearchParams',
    '--files', '*.js',
    '--reason', 'Encodes spaces as +',
    '--fix', 'Use encodeURIComponent instead.',
    '--cwd', cwd, '--home', home, '--json',
  );
  assert.equal(addRuleRes.code, 0, addRuleRes.stderr);
  const ruleData = JSON.parse(addRuleRes.stdout);
  assert.equal(ruleData.sha256, await computeDirectorySha256(packDir));
  const writtenManifest = JSON.parse(readFileSync(join(packDir, 'svega-pack.json'), 'utf8'));
  assert.equal(writtenManifest.filePatternChecks?.[0]?.id, 'no-urlsearchparams');
  assert.equal(writtenManifest.guard?.patternChecks, undefined);

  const ctx = JSON.parse((await invoke('context', '--cwd', cwd, '--home', home, '--json')).stdout);
  assert.equal(ctx.readiness.level, 'custom-configured');
  assert.ok(ctx.readiness.gate.effective.includes('pattern:no-urlsearchparams'));

  writeFileSync(join(cwd, 'app.js'), 'export const ok = 1;\nexport const q = new URLSearchParams("a=b");\n');
  const blocked = await invoke('check', '--cwd', cwd, '--home', home, '--json');
  assert.equal(blocked.code, 1, blocked.stdout);
  const checkData = JSON.parse(blocked.stdout);
  const patternCheck = checkData.checks.find((c: { tool: string }) => c.tool === 'pattern');
  assert.equal(patternCheck?.status, 'fail');
  assert.equal(patternCheck?.blocking[0]?.ruleId, 'no-urlsearchparams');
  assert.equal(patternCheck?.blocking[0]?.line, 2);

  const dupRule = await invoke(
    'pack', 'add-rule', 'acme-web',
    '--id', 'no-urlsearchparams',
    '--pattern', 'URLSearchParams',
    '--message', 'Duplicate',
    '--cwd', cwd, '--home', home,
  );
  assert.equal(dupRule.code, 1);
  assert.match(dupRule.stderr, /already exists/);
});

test('CLI commands load .svega.json overlays with prerelease aliases cleanly from single raw read', async (t) => {
  const { cwd, home } = fixture(t);
  writeFileSync(join(cwd, '.svega.json'), JSON.stringify({
    guard: {
      requireLandingVerdict: { enabled: true, branches: ['main'] },
      patternChecks: [{ id: 'no-bad', pattern: 'FORBIDDEN_TOKEN', reason: 'Do not use' }],
    },
    verify: {
      surfaces: [{ kind: 'cli', launch: 'node ./bin/demo.js', smoke: 'node ./bin/demo.js --help' }],
    },
  }, null, 2) + '\n');

  const statusRes = await invoke('status', '--cwd', cwd, '--home', home, '--json');
  assert.equal(statusRes.code, 0, statusRes.stderr);
  assert.equal(JSON.parse(statusRes.stdout).readiness.level, 'custom-configured');

  const explainRes = await invoke('pack', 'explain', '--cwd', cwd, '--home', home);
  assert.equal(explainRes.code, 0, explainRes.stderr);
  assert.match(explainRes.stdout, /no-bad/);
  assert.match(explainRes.stdout, /startCommand=node \.\/bin\/demo\.js/);

  writeFileSync(join(cwd, 'bad.ts'), 'export const x = "FORBIDDEN_TOKEN";\n');
  const checkRes = await invoke('check', '--cwd', cwd, '--home', home);
  assert.equal(checkRes.code, 1);
  assert.match(checkRes.stdout, /no-bad/);
});
