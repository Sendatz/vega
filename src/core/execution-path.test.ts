import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { basename, dirname, isAbsolute, join } from 'node:path';
import test from 'node:test';
import { economicsSamplesPath } from './economics-store.js';
import { executionCostsPath } from './execution-path.js';

const invalidId = /Invalid repository ID/;

test('execution costs sit beside the routing samples of the same repository', () => {
  const costs = executionCostsPath('cache', 'repo-1');
  const samples = economicsSamplesPath('cache', 'repo-1');

  assert.equal(dirname(costs), dirname(samples));
  assert.equal(basename(costs), 'repo-1.executions.json');
  assert.notEqual(costs, samples);
  assert.notEqual(costs, economicsSamplesPath('cache'));
});

test('a repository ID always maps to one path and different IDs never share it', () => {
  assert.equal(executionCostsPath('cache', 'repo-1'), executionCostsPath('cache', 'repo-1'));
  assert.notEqual(executionCostsPath('cache', 'repo-1'), executionCostsPath('cache', 'repo-2'));
  assert.notEqual(executionCostsPath('cache', 'repo-1'), executionCostsPath('other', 'repo-1'));
});

test('relative and absolute cache roots keep their meaning', () => {
  const relative = join('cache dir', 'キャッシュ');
  const absolute = join(import.meta.dirname, relative);

  assert.equal(isAbsolute(executionCostsPath(relative, 'repo-1')), false);
  assert.equal(executionCostsPath(relative, 'repo-1'), join(dirname(economicsSamplesPath(relative, 'repo-1')), 'repo-1.executions.json'));
  assert.equal(isAbsolute(executionCostsPath(absolute, 'repo-1')), true);
  assert.equal(executionCostsPath(absolute, 'repo-1'), join(dirname(economicsSamplesPath(absolute, 'repo-1')), 'repo-1.executions.json'));
});

test('empty, malformed and traversing IDs are rejected', () => {
  for (const repoId of ['', ' ', '.', '..', '../repo', 'repo/../other', 'a/b', 'a\\b', '/repo', '-repo', 'repo\n', 'a'.repeat(65)]) {
    assert.throws(() => executionCostsPath('cache', repoId), invalidId, JSON.stringify(repoId));
  }
});

test('missing and non-string IDs are rejected instead of being coerced or falling back', () => {
  assert.throws(() => Reflect.apply(executionCostsPath, undefined, ['cache']), invalidId);
  for (const repoId of [undefined, null, 1, true, ['repo-1'], { toString: () => 'repo-1' }]) {
    assert.throws(() => Reflect.apply(executionCostsPath, undefined, ['cache', repoId]), invalidId, String(repoId));
  }
});

test('the ID of the global routing samples is rejected', () => {
  assert.throws(() => executionCostsPath('cache', 'global'), invalidId);
});

test('resolving a path creates nothing', () => {
  const root = join(import.meta.dirname, 'execution-path-absent');

  executionCostsPath(root, 'repo-1');

  assert.equal(existsSync(root), false);
});
