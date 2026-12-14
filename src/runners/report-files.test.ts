import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { namesReportedFile, workspaceFiles } from './report-files.js';

function fixture(t: TestContext): { readonly root: string; readonly outside: string } {
  const base = mkdtempSync(join(tmpdir(), 'svega-report-files-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const root = join(base, 'root');
  const outside = join(base, 'outside');
  mkdirSync(root);
  mkdirSync(outside);
  return { root, outside };
}

function file(path: string): string {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, '');
  return path;
}

test('only a regular file under the working directory names a file', (t) => {
  const { root } = fixture(t);
  file(join(root, 'real.test.js'));
  mkdirSync(join(root, 'folder.test.js'));
  const namesFile = workspaceFiles({ cwd: root, root });
  assert.equal(namesFile('real.test.js'), true);
  assert.equal(namesFile('absent.test.js'), false);
  assert.equal(namesFile('real.test.js/child'), false);
  assert.equal(namesFile('folder.test.js'), false);
  assert.equal(namesFile(''), false);
});

test('nothing names a file without a workspace', () => {
  const namesFile = workspaceFiles(undefined);
  assert.equal(namesFile(import.meta.filename), false);
  assert.equal(namesReportedFile(namesFile, import.meta.filename), false);
});

test('a path outside the root does not name a file', (t) => {
  const { root, outside } = fixture(t);
  const external = file(join(outside, 'external.test.js'));
  const namesFile = workspaceFiles({ cwd: root, root });
  assert.equal(namesFile(external), false);
  assert.equal(namesFile('../outside/external.test.js'), false);
});

test('the root matches both its given and its real spelling', (t) => {
  const { root, outside } = fixture(t);
  const real = file(join(root, 'real.test.js'));
  const alias = join(outside, 'alias');
  symlinkSync(root, alias);
  const namesFile = workspaceFiles({ cwd: alias, root: alias });
  assert.equal(namesFile('real.test.js'), true);
  assert.equal(namesFile(realpathSync(real)), true);
});

test('an internal symlink is followed to what it points at', (t) => {
  const { root } = fixture(t);
  file(join(root, 'lib', 'target.test.js'));
  symlinkSync(join('lib', 'target.test.js'), join(root, 'file-link'));
  symlinkSync('lib', join(root, 'folder-link'));
  symlinkSync('absent', join(root, 'dangling-link'));
  const namesFile = workspaceFiles({ cwd: root, root });
  assert.equal(namesFile('file-link'), true);
  assert.equal(namesFile('folder-link'), false);
  assert.equal(namesFile('folder-link/target.test.js'), true);
  assert.equal(namesFile('dangling-link'), false);
});

test('a symlink that leaves the root is conservatively treated as a file', (t) => {
  const { root, outside } = fixture(t);
  symlinkSync(outside, join(root, 'outside-link'));
  symlinkSync(join(outside, 'absent'), join(root, 'dangling-outside-link'));
  const namesFile = workspaceFiles({ cwd: root, root });
  assert.equal(namesFile('outside-link'), true);
  assert.equal(namesFile('outside-link/absent'), true);
  assert.equal(namesFile('dangling-outside-link'), true);
});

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

test('a reported name matches literal backslashes or the control characters they print for', (t) => {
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

test('an exhausted probe budget answers unknown names with the fallback and keeps cached answers', (t) => {
  const { root } = fixture(t);
  file(join(root, 'late.test.js'));
  const namesFile = workspaceFiles({ cwd: root, root });
  for (let index = 0; index < 256; index += 1) assert.equal(namesFile(`absent-${index}`), false);
  assert.equal(namesFile('late.test.js'), true);
  assert.equal(namesFile('unknown'), true);
  assert.equal(namesFile('unknown', false), false);
  assert.equal(namesReportedFile(namesFile, 'unknown'), true);
  assert.equal(namesReportedFile(namesFile, 'unknown', false), false);
  assert.equal(namesFile('absent-0'), false);

  const fresh = workspaceFiles({ cwd: root, root });
  assert.equal(fresh('unknown'), false);
  assert.equal(fresh('late.test.js'), true);
});

test('repeated cached names do not spend the probe budget', (t) => {
  const { root } = fixture(t);
  const namesFile = workspaceFiles({ cwd: root, root });
  for (let index = 0; index < 255; index += 1) namesFile(`absent-${index}`);
  for (let index = 0; index < 255; index += 1) namesFile(`absent-${index}`);
  assert.equal(namesFile('last-probe'), false);
  assert.equal(namesFile('over-budget'), true);
});
