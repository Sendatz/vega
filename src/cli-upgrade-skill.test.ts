import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { cliVersion } from './cli-main.js';
import { fixture, invoke } from './cli-pure.test.fixture.js';

test('upgrade --apply preserves locally modified copy-mode skill and reports needs-attention with exit 1', async (t) => {
  const { cwd, home } = fixture(t);
  mkdirSync(join(home, '.claude', 'skills', 'svega'), { recursive: true });
  const skillDir = join(home, '.claude', 'skills', 'svega');
  writeFileSync(join(skillDir, 'SKILL.md'), '# User edited skill\n');
  writeFileSync(
    join(skillDir, '.svega-managed-skill'),
    JSON.stringify({
      path: skillDir,
      source: join(process.cwd(), 'skills', 'svega'),
      skill: 'svega',
      version: cliVersion(),
      hashAlgorithm: 'skill-tree-v1',
      contentHash: '0'.repeat(64),
    }) + '\n',
  );

  const preview = await invoke('upgrade', '--cwd', cwd, '--home', home, '--json');
  assert.equal(preview.code, 0);
  const previewJson = JSON.parse(preview.stdout);
  assert.ok(previewJson.findings.some((f: { code: string }) => f.code === 'skills-modified'));

  const applyRes = await invoke('upgrade', '--apply', '--cwd', cwd, '--home', home, '--json');
  assert.equal(applyRes.code, 1);
  const applyJson = JSON.parse(applyRes.stdout);
  assert.equal(applyJson.outcome, 'needs-attention');
  assert.ok(applyJson.remainingManual.some((f: { code: string }) => f.code === 'skills-modified'));
  assert.equal(readFileSync(join(skillDir, 'SKILL.md'), 'utf8'), '# User edited skill\n');
});
