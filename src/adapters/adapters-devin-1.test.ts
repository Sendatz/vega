import assert from 'node:assert/strict';

import { mkdir, readFile, symlink, writeFile } from 'node:fs/promises';

import { join } from 'node:path';

import { test } from 'node:test';

import { computeSkillTreeHash, inspectHarnessStatuses, installHarnesses } from './harness-installer.js';

import { fixture } from './adapters.test.fixture.js';

test('computeSkillTreeHash hashes nested files deterministically, excludes root markers, and rejects internal symlinks', async (t) => {
  const dir = await fixture(t);
  await mkdir(join(dir, 'references'), { recursive: true });
  await writeFile(join(dir, 'SKILL.md'), '# Skill\n');
  await writeFile(join(dir, 'references', 'model-checks.md'), '# Checks v1\n');

  const h1 = computeSkillTreeHash(dir);
  await writeFile(join(dir, '.svega-managed-skill'), '{"version":"0.3.0"}\n');
  await writeFile(join(dir, '.svega-managed.json'), '{"version":"0.3.0"}\n');
  const h2 = computeSkillTreeHash(dir);
  assert.equal(h1, h2);

  await writeFile(join(dir, 'references', 'model-checks.md'), '# Checks v2\n');
  const h3 = computeSkillTreeHash(dir);
  assert.notEqual(h1, h3);

  await symlink(join(dir, 'SKILL.md'), join(dir, 'references', 'escape.md'));
  assert.throws(() => computeSkillTreeHash(dir), /Unexpected symlink in skill tree/);
});

test('same-semver nested file change triggers automatic copy-mode skill refresh while preserving user-edited copies', async (t) => {
  const home = await fixture(t);
  const bundle = join(home, 'bundle');
  const skills = ['svega', 'svega-help', 'svega-pack', 'svega-verify', 'svega-autopilot', 'svega-evolve'];
  for (const name of skills) {
    const dir = join(bundle, 'skills', name);
    await mkdir(join(dir, 'references'), { recursive: true });
    await writeFile(join(dir, 'SKILL.md'), `# ${name} v0.3.0\n`);
    await writeFile(join(dir, 'references', 'model-checks.md'), `# ${name} checks v1\n`);
  }

  const baseOptions = {
    homeDir: home,
    env: {},
    svegaRoot: bundle,
    harnesses: ['cursor'] as const,
    currentVersion: '0.3.0',
    createSkillLink: async () => { throw Object.assign(new Error('Junction denied'), { code: 'EPERM' }); },
  };

  const platform = process.platform;
  t.after(() => Object.defineProperty(process, 'platform', { value: platform }));
  Object.defineProperty(process, 'platform', { value: 'win32' });

  await installHarnesses(baseOptions);
  const initialStatus = inspectHarnessStatuses(baseOptions).find(({ harness }) => harness === 'cursor');
  assert.equal(initialStatus?.staleSkills, undefined);
  assert.equal(initialStatus?.modifiedSkills, undefined);

  await writeFile(join(bundle, 'skills', 'svega', 'references', 'model-checks.md'), '# svega checks v2\n');
  const editedPath = join(home, '.cursor', 'skills', 'svega-verify', 'SKILL.md');
  await writeFile(editedPath, '# User local override\n');

  const drifted = inspectHarnessStatuses(baseOptions).find(({ harness }) => harness === 'cursor');
  assert.deepEqual(drifted?.staleSkills, ['svega']);
  assert.deepEqual(drifted?.modifiedSkills, ['svega-verify']);

  const [repaired] = await installHarnesses(baseOptions);
  assert.equal(repaired?.staleSkills, undefined);
  assert.deepEqual(repaired?.modifiedSkills, ['svega-verify']);
  assert.equal(
    await readFile(join(home, '.cursor', 'skills', 'svega', 'references', 'model-checks.md'), 'utf8'),
    '# svega checks v2\n',
  );
  assert.equal(await readFile(editedPath, 'utf8'), '# User local override\n');
});
