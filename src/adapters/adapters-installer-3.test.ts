import assert from 'node:assert/strict';

import { mkdir, readFile, writeFile } from 'node:fs/promises';

import { join } from 'node:path';

import { test } from 'node:test';

import { inspectHarnessStatuses, installHarnesses, uninstallHarnesses } from './harness-installer.js';

import { generateScheduleArtifact, isScheduleMode, isScheduleTarget } from './schedules.js';

import { fixture } from './adapters.test.fixture.js';

test('a Windows skill copy failure rolls back the new skills before writing hooks', async (t) => {
  const home = await fixture(t);
  const bundle = join(home, 'bundle');
  const skills = join(home, '.cursor', 'skills');
  const existing = join(skills, 'svega-evolve');
  await mkdir(join(bundle, 'skills', 'svega'), { recursive: true });
  await mkdir(existing, { recursive: true });
  await writeFile(join(existing, 'SKILL.md'), '# Keep');
  const options = {
    homeDir: home, env: {}, svegaRoot: bundle, harnesses: ['cursor'] as const,
    createSkillLink: async () => { throw Object.assign(new Error('Junction denied'), { code: 'EPERM' }); },
  };
  const platform = process.platform;
  t.after(() => Object.defineProperty(process, 'platform', { value: platform }));
  Object.defineProperty(process, 'platform', { value: 'win32' });

  await assert.rejects(installHarnesses(options), { code: 'ENOENT' });
  const status = inspectHarnessStatuses(options).find(({ harness }) => harness === 'cursor');
  assert.equal(status?.hookInstalled, false);
  assert.equal(status?.skillsInstalled, 0);
  assert.equal(await readFile(join(existing, 'SKILL.md'), 'utf8'), '# Keep');
});

test('generates every schedule target and validates modes and calendar inputs', () => {
  const targets = ['github-actions', 'launchd', 'cron', 'systemd', 'docker'] as const;
  const canonicalModes = ['full-check', 'fix-suggestions', 'suggest-by-impact', 'suggest-tickets'] as const;
  const legacyModes = ['nightly-audit', 'nightly-fix', 'impact-scout', 'ticket-harvester'] as const;
  assert.equal(isScheduleTarget('kubernetes'), false);
  assert.equal(isScheduleMode('audit'), false);
  const options = { repoRoot: '/data/Space & Co', slug: 'Space & Co', hour: 3, minute: 15 };
  for (const target of targets) {
    assert.equal(isScheduleTarget(target), true);
    for (const mode of canonicalModes) {
      assert.equal(isScheduleMode(mode), true);
      const artifact = generateScheduleArtifact({ ...options, target, mode });
      assert.ok(artifact.filename.includes(mode));
      const content = artifact.files.map((file) => file.content).join('\n');
      assert.match(content, /SVEGA_CACHE_DIR/);
    }
    for (const mode of legacyModes) {
      assert.equal(isScheduleMode(mode), true);
      const artifact = generateScheduleArtifact({ ...options, target, mode });
      assert.ok(canonicalModes.includes(artifact.mode));
    }
  }
  const render = (target: typeof targets[number]) => generateScheduleArtifact({ ...options, target, mode: 'full-check' });
  assert.match(render('github-actions').content,
    /cron: "15 3 \* \* \*"[\s\S]*fetch-depth: 0[\s\S]*npm install --global @sendatz\/vega[\s\S]*svega check --full/);
  assert.match(generateScheduleArtifact({
    ...options, target: 'github-actions', mode: 'impact-scout', cacheRoot: '/runner/cache dir',
  }).content, /SVEGA_CACHE_DIR='\/runner\/cache dir'[\s\S]*svega suggest-tasks --source impact/);
  assert.match(render('launchd').content, /com\.sendatz\.vega\.space-co\.full-check/);
  assert.match(render('launchd').content, /caffeinate<\/string>\s*<string>-i<\/string>\s*<string>svega<\/string>\s*<string>check<\/string>\s*<string>--full<\/string>/);
  assert.match(render('launchd').content, /Space &amp; Co/);
  assert.match(render('cron').content, /15 3 \* \* \* .* '([^']*\/)?Space & Co'.*svega check --full/);
  const systemd = render('systemd');
  assert.match(systemd.content, /OnCalendar=\*-\*-\* 03:15:00/);
  assert.ok(systemd.files.some(({ filename, content }) => filename.endsWith('.service') && content.includes('ExecStart=svega check --full')));
  assert.match(render('docker').content, /node:22-alpine[\s\S]*@sendatz\/vega[\s\S]*crond/);
  assert.throws(() => generateScheduleArtifact({ ...options, target: 'cron', mode: 'full-check', hour: 24 }), /hour/i);
});

test('installing T3 alone registers the detected provider hook and tracks its ownership', async (t) => {
  const home = await fixture(t);
  const codex = join(home, '.codex');
  await mkdir(codex);
  const options = { homeDir: home, env: { PATH: '' }, svegaRoot: join(home, 'bundle') };
  const t3 = { ...options, harnesses: ['t3'] as const };
  const provider = { ...options, harnesses: ['codex'] as const };
  const hook = join(codex, 'hooks.json');
  const [status] = await installHarnesses(t3);
  assert.equal(status?.hookMode, 'provider');
  assert.equal(status.hookInstalled, true);
  assert.match(await readFile(hook, 'utf8'), /svega hook codex/);

  await installHarnesses(provider);
  await uninstallHarnesses(t3);
  assert.match(await readFile(hook, 'utf8'), /svega hook codex/);
  await uninstallHarnesses(provider);
  await assert.rejects(readFile(hook), { code: 'ENOENT' });
});
