import assert from 'node:assert/strict';

import { symlinkSync } from 'node:fs';

import { join } from 'node:path';

import test from 'node:test';

import { namesReportedFile, workspaceFiles } from './report-files.js';

import { cacheFixture, file, fixture } from './report-files.test.fixture.js';

const posixOnly = { skip: process.platform === 'win32' };

test('a cyclic symlink is conservatively treated as a file', (t) => {
  const { root } = fixture(t);
  symlinkSync('second', join(root, 'first'));
  symlinkSync('first', join(root, 'second'));
  assert.equal(workspaceFiles({ cwd: root, root })('first'), true);
});

test('a nested working directory reaches internal siblings but not external ones', (t) => {
  const { root, outside } = fixture(t);
  const cwd = join(root, 'packages', 'app');
  file(join(cwd, 'own.test.js'));
  file(join(root, 'packages', 'lib', 'sibling.test.js'));
  file(join(outside, 'external.test.js'));
  const namesFile = workspaceFiles({ cwd, root });
  assert.equal(namesFile('own.test.js'), true);
  assert.equal(namesFile('../lib/sibling.test.js'), true);
  assert.equal(namesFile('../../../outside/external.test.js'), false);
});

test('a reported name matches literal backslashes or the control characters they print for', posixOnly, (t) => {
  const { root } = fixture(t);
  const controls = { b: '\b', f: '\f', n: '\n', r: '\r', t: '\t', v: '\v' };
  for (const [letter, character] of Object.entries(controls)) {
    file(join(root, `control-${character}.js`));
    file(join(root, `literal-\\${letter}.js`));
  }
  const namesFile = workspaceFiles({ cwd: root, root });
  for (const [letter, character] of Object.entries(controls)) {
    assert.equal(namesReportedFile(namesFile, `control-\\${letter}.js`), true);
    assert.equal(namesReportedFile(namesFile, `control-${character}.js`), true);
    assert.equal(namesReportedFile(namesFile, `literal-\\${letter}.js`), true);
  }
  assert.equal(namesReportedFile(namesFile, 'absent-\\n.js'), false);
});

test('a printed name mixing literal backslashes and control characters names the file in either order', posixOnly, async (t) => {
  const { root } = await cacheFixture(t);
  file(join(root, 'literal-first-\\t-\t.js'));
  file(join(root, 'control-first-\n-\\n.js'));
  file(join(root, 'eight-\\b\f\\n\r\\t\v\\b\f.js'));
  const namesFile = workspaceFiles({ cwd: root, root });
  assert.equal(namesReportedFile(namesFile, 'literal-first-\\t-\\t.js'), true);
  assert.equal(namesReportedFile(namesFile, 'control-first-\\n-\\n.js'), true);
  assert.equal(namesReportedFile(namesFile, 'eight-\\b\\f\\n\\r\\t\\v\\b\\f.js'), true);
  assert.equal(namesReportedFile(namesFile, 'literal-first-\\t-\\n.js'), false);
  assert.equal(namesReportedFile(namesFile, 'control-first-\\n-\\t.js'), false);
  assert.equal(namesReportedFile(namesFile, 'absent-\\t-\\t.js'), false);
});

test('a printed name with more than eight ambiguous sequences is only proved literally or fully decoded', posixOnly, async (t) => {
  const { root } = await cacheFixture(t);
  const printed = (prefix: string): string => `${prefix}-${'\\t'.repeat(9)}.js`;
  file(join(root, printed('literal')));
  file(join(root, `decoded-${'\t'.repeat(9)}.js`));
  file(join(root, `mixed-\\t${'\t'.repeat(8)}.js`));
  const namesFile = workspaceFiles({ cwd: root, root });
  for (const fallback of [true, false]) {
    assert.equal(namesReportedFile(namesFile, printed('literal'), fallback), true);
    assert.equal(namesReportedFile(namesFile, printed('decoded'), fallback), true);
    assert.equal(namesReportedFile(namesFile, printed('mixed'), fallback), fallback);
    assert.equal(namesReportedFile(namesFile, printed('absent'), fallback), fallback);
  }
  assert.equal(namesReportedFile(namesFile, printed('absent')), true);
});
