import assert from 'node:assert/strict';

import { mkdir, readFile, readlink, realpath, symlink, writeFile } from 'node:fs/promises';

import { join } from 'node:path';

import { test } from 'node:test';

import { inspectHarnessStatuses, installHarnesses, uninstallHarnesses } from './harness-installer.js';

import { fixture } from './adapters.test.fixture.js';

test('Windows skill installs create absolute junctions and uninstall only their own links', async (t) => {
  const home = await fixture(t);
  const skills = ['svega', 'svega-help', 'svega-pack', 'svega-verify', 'svega-autopilot', 'svega-evolve'];
  const bundle = join(home, 'bundle');
  for (const name of skills) await mkdir(join(bundle, 'skills', name), { recursive: true });
  const userSkill = join(home, '.cursor', 'skills', 'svega-help');
  await mkdir(userSkill, { recursive: true });
  await writeFile(join(userSkill, 'SKILL.md'), '# User skill');
  let links = 0;
  const options = {
    homeDir: home, env: {}, svegaRoot: bundle, harnesses: ['cursor'] as const,
    createSkillLink: async (...args: Parameters<typeof symlink>) => {
      const [source, , type] = args;
      assert.equal(type, 'junction');
      assert.ok(skills.some((name) => source === join(bundle, 'skills', name)));
      links++;
      await symlink(...args);
    },
  };
  const platform = process.platform;
  t.after(() => Object.defineProperty(process, 'platform', { value: platform }));
  Object.defineProperty(process, 'platform', { value: 'win32' });
  const [installed] = await installHarnesses(options);
  assert.equal(links, skills.length * 2 - 1);
  assert.equal(installed?.skillsInstalled, skills.length - 1);
  assert.equal(installed?.hookInstalled, true);
  const source = await realpath(join(bundle, 'skills', 'svega'));
  const shared = join(home, '.agents', 'skills', 'svega');
  assert.equal(await realpath(shared), source);
  const [removed] = await uninstallHarnesses(options);
  assert.equal(removed?.skillsInstalled, 0);
  assert.equal(removed?.hookInstalled, false);
  assert.equal(await readFile(join(userSkill, 'SKILL.md'), 'utf8'), '# User skill');
  await assert.rejects(readlink(shared), { code: 'ENOENT' });
  assert.equal(await realpath(join(bundle, 'skills', 'svega')), source);
});

test('Windows managed copies survive reinstallation and keep shared skills until the last uninstall', async (t) => {
  const home = await fixture(t);
  const bundle = join(home, 'bundle');
  const skills = ['svega', 'svega-help', 'svega-pack', 'svega-verify', 'svega-autopilot', 'svega-evolve'];
  for (const name of skills) {
    const directory = join(bundle, 'skills', name);
    await mkdir(directory, { recursive: true });
    await writeFile(join(directory, 'SKILL.md'), '# Bundled skill');
  }
  const userSkill = join(home, '.cursor', 'skills', 'svega-help');
  await mkdir(userSkill, { recursive: true });
  await writeFile(join(userSkill, 'SKILL.md'), '# User skill');
  const options = {
    homeDir: home, env: {}, svegaRoot: bundle, harnesses: ['cursor', 'codex'] as const,
    createSkillLink: async () => { throw Object.assign(new Error('Junction denied'), { code: 'EPERM' }); },
  };
  const platform = process.platform;
  t.after(() => Object.defineProperty(process, 'platform', { value: platform }));
  Object.defineProperty(process, 'platform', { value: 'win32' });

  await installHarnesses(options);
  const shared = join(home, '.agents', 'skills', 'svega', 'SKILL.md');
  await writeFile(shared, '# Local edit');
  await installHarnesses(options);
  assert.deepEqual(inspectHarnessStatuses(options).filter(({ hookInstalled }) => hookInstalled)
    .map(({ harness, skillsInstalled }) => [harness, skillsInstalled]), [['codex', 6], ['cursor', 5], ['t3', 0]]);
  assert.equal(await readFile(shared, 'utf8'), '# Local edit');
  await uninstallHarnesses({ ...options, harnesses: ['cursor'] });
  assert.equal(await readFile(shared, 'utf8'), '# Local edit');
  await uninstallHarnesses({ ...options, harnesses: ['codex'] });
  assert.equal(inspectHarnessStatuses(options).some(({ skillsInstalled }) => skillsInstalled > 0), false);
  await assert.rejects(readFile(shared), { code: 'ENOENT' });
  assert.equal(await readFile(join(userSkill, 'SKILL.md'), 'utf8'), '# User skill');
  assert.equal(await readFile(join(bundle, 'skills', 'svega', 'SKILL.md'), 'utf8'), '# Bundled skill');
});
