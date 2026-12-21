import assert from 'node:assert/strict';

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';

import { join } from 'node:path';

import { test } from 'node:test';

import { fixture, invoke } from './cli-ext.test.fixture.js';

test('convergent upgrade: short-name and wildcard match.repos never emit phantom pack-bootstrap-drift', async (t) => {
  for (const selector of ['search', 'acme/*']) {
    const { cwd, home, root, git } = fixture(t);
    git('remote', 'add', 'origin', 'https://github.com/acme/search.git');
    writeFileSync(join(cwd, 'package.json'), JSON.stringify({
      name: '@acme/search',
      version: '1.0.0',
      bin: { search: './bin/search.js' },
    }, null, 2) + '\n');
    mkdirSync(join(cwd, 'bin'), { recursive: true });
    writeFileSync(join(cwd, 'bin', 'search.js'), '#!/usr/bin/env node\nprocess.exit(0);\n');
    git('add', '.');
    git('-c', 'user.name=Svega', '-c', 'user.email=svega@example.test', 'commit', '-m', 'Add CLI');

    const packDir = join(root, 'broad-pack');
    mkdirSync(packDir, { recursive: true });
    const manifestPath = join(packDir, 'svega-pack.json');
    const originalManifest = JSON.stringify({
      version: 1,
      id: 'search',
      name: 'Search Policy',
      scope: 'project',
      match: { repos: [selector] },
      filePatternChecks: [{ id: 'no-todo', pattern: 'FIXME_NOW', reason: 'Keep clean' }],
    }, null, 2) + '\n';
    writeFileSync(manifestPath, originalManifest);
    assert.equal((await invoke('pack', 'register', packDir, '--cwd', cwd, '--home', home)).code, 0);

    const statusRes = await invoke('status', '--cwd', cwd, '--home', home, '--json');
    assert.equal(statusRes.code, 0, statusRes.stderr);
    const statusData = JSON.parse(statusRes.stdout);
    assert.equal(statusData.upgrade.upToDate, true, `selector=${selector} should be upToDate in status`);
    assert.deepEqual(statusData.upgrade.findings, []);
    assert.deepEqual(statusData.upgrade.actions, []);

    const previewRes = await invoke('upgrade', '--cwd', cwd, '--home', home, '--json');
    assert.equal(previewRes.code, 0, previewRes.stderr);
    const previewData = JSON.parse(previewRes.stdout);
    assert.equal(previewData.upToDate, true, `selector=${selector} should be upToDate in preview`);
    assert.deepEqual(previewData.findings, []);

    const applyRes = await invoke('upgrade', '--apply', '--cwd', cwd, '--home', home, '--json');
    assert.equal(applyRes.code, 0, applyRes.stderr);
    const applyData = JSON.parse(applyRes.stdout);
    assert.equal(applyData.outcome, 'clean');
    assert.equal(applyData.after.upToDate, true);
    assert.equal(readFileSync(manifestPath, 'utf8'), originalManifest);
  }
});
