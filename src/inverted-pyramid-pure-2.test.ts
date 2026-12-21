import assert from 'node:assert/strict';

import { rmSync, writeFileSync } from 'node:fs';

import { join } from 'node:path';

import { test } from 'node:test';

import { fixture, recordArgs } from './inverted-pyramid.test.fixture.js';

test('verdict check rejects a retargeted PR and rejects explicit heads with mismatched checkout policy', async (t) => {
  const { cwd, git, cli, json, commit } = fixture(t);
  const trunk = git('rev-parse', 'HEAD');
  git('switch', '-qc', 'topic');
  const parent = commit('parent.txt', 'Parent change\n', 'Stack parent');
  const head = commit('topic.txt', 'Topic change\n', 'Stack child');
  await json([...recordArgs('12'), '--base', parent]);
  assert.partialDeepStrictEqual(await json(['verdict', 'check', '--pr', '12', '--base', parent]), { valid: true });
  assert.partialDeepStrictEqual(await json(['verdict', 'check', '--pr', '12', '--base', trunk, '--head', head], 1), { valid: false });

  git('switch', '-qc', 'alt-policy', trunk);
  const altHead = commit('.svega.json', JSON.stringify({ policyPreset: 'strict' }), 'Add strict policy');
  git('switch', '-q', 'main');
  const mismatched = await cli(...recordArgs('13'), '--base', trunk, '--head', altHead);
  assert.equal(mismatched.status, 1, mismatched.stdout);
  assert.match(mismatched.stderr, /Checked-out worktree differs/i);

  writeFileSync(join(cwd, 'custom-pack.json'), '{"version":1,"id":"dirty","name":"Dirty","scope":"repo"}');
  const dirty = await cli(...recordArgs('14'), '--base', trunk, '--head', trunk);
  assert.equal(dirty.status, 1, dirty.stdout);
  assert.match(dirty.stderr, /Uncommitted or untracked changes/i);
  rmSync(join(cwd, 'custom-pack.json'));
});
