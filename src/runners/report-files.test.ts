import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { ensureDir, resolveCacheRoot } from '../core/cache.js';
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

async function cacheFixture(t: TestContext): Promise<{ readonly root: string; readonly outside: string }> {
  const cache = resolveCacheRoot();
  await ensureDir(cache);
  const base = mkdtempSync(join(cache, 'svega-report-files-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const root = join(base, 'root');
  const outside = join(base, 'outside');
  mkdirSync(root);
  mkdirSync(outside);
  return { root, outside };
}

function osSeesFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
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

test('a printed name mixing literal backslashes and control characters names the file in either order', async (t) => {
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

test('a printed name with more than eight ambiguous sequences is only proved literally or fully decoded', async (t) => {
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

test('every spelling of a printed name draws on the shared probe budget and the caller fallback', async (t) => {
  const { root } = await cacheFixture(t);
  file(join(root, 'literal-\\n.js'));
  file(join(root, 'late-\\t-\t.js'));
  for (const fallback of [true, false]) {
    const namesFile = workspaceFiles({ cwd: root, root });
    for (let index = 0; index < 254; index += 1) namesFile(`absent-${index}`);
    assert.equal(namesReportedFile(namesFile, 'late-\\t-\\t.js', fallback), fallback);
    assert.equal(namesReportedFile(namesFile, 'literal-\\n.js', false), false);
  }

  const lastProbe = workspaceFiles({ cwd: root, root });
  for (let index = 0; index < 255; index += 1) lastProbe(`absent-${index}`);
  assert.equal(namesReportedFile(lastProbe, 'literal-\\n.js', false), true);

  const shared = workspaceFiles({ cwd: root, root });
  assert.equal(namesReportedFile(shared, '\\n'.repeat(8), false), false);
  assert.equal(shared('literal-\\n.js', false), false);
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

test('an internal absolute symlink under an aliased root agrees with its real spelling', async (t) => {
  const { root, outside } = await cacheFixture(t);
  const realRoot = realpathSync(root);
  const alias = join(outside, 'alias');
  symlinkSync(realRoot, alias);
  file(join(root, 'lib', 'target.test.js'));
  mkdirSync(join(root, 'packages', 'app'), { recursive: true });
  symlinkSync(join(realRoot, 'lib'), join(root, 'real-link'));
  symlinkSync(join(alias, 'lib'), join(root, 'alias-link'));
  symlinkSync(realRoot, join(root, 'real-root-link'));
  symlinkSync(alias, join(root, 'alias-root-link'));
  const links = ['real-link', 'alias-link', 'real-root-link/lib', 'alias-root-link/lib'];
  for (const [cwd, prefix] of [[alias, ''], [join(alias, 'packages', 'app'), '../../']] as const) {
    const namesFile = workspaceFiles({ cwd, root: alias });
    for (const link of links) {
      for (const name of [`${prefix}${link}`, join(realRoot, link)]) {
        assert.equal(namesFile(name), false, name);
        assert.equal(namesFile(`${name}/absent`), false, name);
        assert.equal(namesFile(`${name}/target.test.js`), true, name);
      }
    }
  }

  const canonical = workspaceFiles({ cwd: realRoot, root: realRoot });
  for (const link of ['real-link', 'real-root-link/lib']) {
    assert.equal(canonical(link), false, link);
    assert.equal(canonical(`${link}/absent`), false, link);
    assert.equal(canonical(`${link}/target.test.js`), true, link);
  }
  assert.equal(canonical('alias-link'), true, 'a spelling the workspace was not given is external');
});

test('an aliased root keeps external, cyclic and outside paths as before', async (t) => {
  const { root, outside } = await cacheFixture(t);
  const alias = join(outside, 'alias');
  symlinkSync(root, alias);
  const external = file(join(outside, 'external', 'external.test.js'));
  symlinkSync(dirname(external), join(root, 'outside-link'));
  symlinkSync(join(alias, 'second'), join(root, 'first'));
  symlinkSync(join(realpathSync(root), 'first'), join(root, 'second'));
  const namesFile = workspaceFiles({ cwd: alias, root: alias });
  assert.equal(namesFile('outside-link'), true);
  assert.equal(namesFile('outside-link/absent'), true);
  assert.equal(namesFile('first'), true);
  assert.equal(namesFile(external), false);
  assert.equal(namesFile('../external/external.test.js'), false);
});

test('absolute links through either root spelling share one hop budget', async (t) => {
  const { root, outside } = await cacheFixture(t);
  const alias = join(outside, 'alias');
  symlinkSync(root, alias);
  const spellings = [realpathSync(root), alias];
  mkdirSync(join(root, 'folder'));
  let previous = 'folder';
  for (let hop = 1; hop <= 9; hop += 1) {
    symlinkSync(join(spellings[hop % 2] ?? alias, previous), join(root, `hop-${hop}`));
    previous = `hop-${hop}`;
  }
  const namesFile = workspaceFiles({ cwd: alias, root: alias });
  assert.equal(namesFile('hop-8'), false);
  assert.equal(namesFile('hop-9'), true);
});

test('a symlink target is walked component by component under either root spelling', async (t) => {
  const { root, outside } = await cacheFixture(t);
  const alias = join(outside, 'alias');
  symlinkSync(root, alias);
  mkdirSync(join(root, 'lib', 'nested'), { recursive: true });
  file(join(root, 'lib', 'real.js'));
  const external = file(join(outside, 'sibling', 'external.js'));
  mkdirSync(join(outside, 'sibling', 'folder'));
  symlinkSync(join(outside, 'sibling', 'folder'), join(root, 'redirect'));
  for (const [spelling, prefix] of [['real', realpathSync(root)], ['alias', alias], ['relative', '.']] as const) {
    const link = (name: string, target: string): void => symlinkSync(`${prefix}/${target}`, join(root, `${spelling}-${name}`));
    symlinkSync(`${prefix}/lib/nested`, join(root, `${spelling}-shortcut`));
    link('internal', `${spelling}-shortcut/../real.js`);
    link('external', 'redirect/../external.js');
    link('loop', `${spelling}-loop/../never.js`);
    link('ordinary', 'lib/nested/../real.js');
    link('directory', `${spelling}-shortcut/..`);
    link('missing', `${spelling}-shortcut/../absent.js`);
    link('through-file', 'lib/real.js/../real.js');
    link('trailing', 'lib/real.js/');
    link('dot', 'lib/./real.js');
  }
  for (const dir of [alias, realpathSync(root)]) {
    const namesFile = workspaceFiles({ cwd: dir, root: dir });
    for (const spelling of ['real', 'alias', 'relative']) {
      if (spelling === 'alias' && dir !== alias) continue;
      const observed = ['internal', 'external', 'loop', 'ordinary'].map((name) => namesFile(`${spelling}-${name}`));
      assert.deepEqual(observed, [true, true, true, true], spelling);
      assert.equal(namesFile(`${spelling}-directory`), false, spelling);
      assert.equal(namesFile(`${spelling}-directory/real.js`), true, spelling);
      assert.equal(namesFile(`${spelling}-missing`), false, spelling);
      assert.equal(namesFile(`${spelling}-through-file`), false, spelling);
      assert.equal(namesFile(`${spelling}-trailing`), false, spelling);
      assert.equal(namesFile(`${spelling}-dot`), true, spelling);
    }
    assert.equal(namesFile('redirect'), true);
    assert.equal(namesFile(external), false);
  }
});

test('a symlink target that climbs above the root is conservatively treated as a file', async (t) => {
  const { root } = await cacheFixture(t);
  mkdirSync(join(root, 'folder'));
  symlinkSync('../root/folder', join(root, 'relative-climb'));
  symlinkSync(`${realpathSync(root)}/../root/folder`, join(root, 'absolute-climb'));
  const namesFile = workspaceFiles({ cwd: root, root });
  assert.equal(namesFile('relative-climb'), true);
  assert.equal(namesFile('absolute-climb'), true);
});

test('redundant delimiters and dot components in a symlink target root prefix stay internal', async (t) => {
  const { root, outside } = await cacheFixture(t);
  const realRoot = realpathSync(root);
  const alias = join(outside, 'alias');
  symlinkSync(realRoot, alias);
  file(join(root, 'lib', 'file'));
  const spellings: string[] = [];
  for (const spelling of [realRoot, alias]) {
    const parent = dirname(spelling);
    const name = basename(spelling);
    spellings.push(
      `${parent}//${name}`,
      `${parent}/./${name}`,
      `/${spelling}`,
      `/.${spelling}`,
      `/.//./${parent.slice(1)}/.//${name}`,
    );
  }
  const namesFile = workspaceFiles({ cwd: alias, root: alias });
  for (const [index, spelling] of spellings.entries()) {
    const link = (suffix: string, rest: string): string => {
      symlinkSync(`${spelling}${rest}`, join(root, `${suffix}-${index}`));
      return `${suffix}-${index}`;
    };
    const folder = link('folder', '/lib');
    assert.equal(namesFile(folder), false, spelling);
    assert.equal(namesFile(`${folder}/absent`), false, spelling);
    assert.equal(namesFile(`${folder}/file`), true, spelling);
    assert.equal(namesFile(link('root', '')), false, spelling);
    assert.equal(namesFile(link('plain', '/lib/file')), true, spelling);
    assert.equal(namesFile(link('trailing', '/lib/file/')), false, spelling);
    assert.equal(namesFile(link('dot', '/lib/file/.')), false, spelling);
  }
});

test('a symlink target whose prefix only resembles a root is conservatively treated as a file', async (t) => {
  const { root, outside } = await cacheFixture(t);
  const realRoot = realpathSync(root);
  const alias = join(outside, 'alias');
  symlinkSync(realRoot, alias);
  mkdirSync(join(root, 'lib'));
  const targets = [
    `${realRoot}-neighbor/lib`,
    `${alias}-neighbor/lib`,
    `${dirname(realRoot)}//./${basename(realRoot)}.neighbor/lib`,
    `${dirname(realRoot)}/../${basename(dirname(realRoot))}/${basename(realRoot)}/lib`,
    dirname(realRoot),
  ];
  const namesFile = workspaceFiles({ cwd: alias, root: alias });
  for (const [index, target] of targets.entries()) {
    symlinkSync(target, join(root, `neighbor-${index}`));
    assert.equal(namesFile(`neighbor-${index}`), true, target);
  }
});

test('a linked working directory applies parent components in operating system order', async (t) => {
  const { root } = await cacheFixture(t);
  mkdirSync(join(root, 'nested', 'child'), { recursive: true });
  symlinkSync('nested/child', join(root, 'via'));
  symlinkSync('../only-real.js', join(root, 'nested', 'child', 'file-link'));
  symlinkSync('absent', join(root, 'nested', 'dangling'));
  file(join(root, 'nested', 'only-real.js'));
  file(join(root, 'only-lexical.js'));
  const cwd = `${root}/via`;
  const namesFile = workspaceFiles({ cwd, root });
  const names = [
    '../only-real.js',
    '../only-lexical.js',
    '../../only-lexical.js',
    '../../via/../only-real.js',
    '../child/../only-real.js',
    './/..//./only-real.js',
    'file-link',
    'file-link/',
    'file-link/.',
    'file-link/../only-real.js',
    '../only-real.js/',
    '../only-real.js/.',
    '../only-real.js/..',
    '../only-real.js/../only-real.js',
    'absent/../../only-real.js',
    '../dangling',
    '../dangling/../only-real.js',
    '..',
    '../',
    '.',
    `../../../${basename(root)}/only-lexical.js`,
    `../../../../${basename(dirname(root))}/../${basename(dirname(root))}/${basename(root)}/only-lexical.js`,
    `${root}/via/../only-real.js`,
    `${root}/via/../only-lexical.js`,
  ];
  for (const name of names) {
    assert.equal(namesFile(name), osSeesFile(isAbsolute(name) ? name : `${cwd}/${name}`), name);
  }
});

test('a linked directory inside a reported name keeps its physical parent', async (t) => {
  const { root } = await cacheFixture(t);
  mkdirSync(join(root, 'nested', 'child'), { recursive: true });
  symlinkSync('nested/child', join(root, 'via'));
  file(join(root, 'nested', 'only-real.js'));
  file(join(root, 'only-lexical.js'));
  const namesFile = workspaceFiles({ cwd: root, root });
  assert.equal(namesFile('via/../only-real.js'), true);
  assert.equal(namesFile('via/../only-lexical.js'), false);
});

test('escaping by name components is outside while escaping by a link is indeterminate', async (t) => {
  const { root, outside } = await cacheFixture(t);
  file(join(outside, 'external.js'));
  mkdirSync(join(root, 'nested', 'child'), { recursive: true });
  symlinkSync('nested/child', join(root, 'via'));
  symlinkSync(outside, join(root, 'away'));
  symlinkSync('../..', join(root, 'nested', 'climb'));
  const linked = workspaceFiles({ cwd: `${root}/via`, root });
  assert.equal(linked('../../../outside/external.js'), false);
  assert.equal(linked('../../../outside/absent.js'), false);
  assert.equal(linked('../../away/../outside/external.js'), true);
  assert.equal(linked('../climb/absent.js'), true);
  assert.equal(workspaceFiles({ cwd: `${root}/away`, root })('absent.js'), true);
});

test('a root alias whose stored target has a parent component maps to the physical root', async (t) => {
  const { root: base } = await cacheFixture(t);
  const root = join(base, 'nested', 'repo');
  mkdirSync(join(base, 'nested', 'dir'), { recursive: true });
  mkdirSync(join(root, 'lib'), { recursive: true });
  file(join(root, 'file'));
  file(join(root, 'lib', 'hit'));
  file(join(base, 'repo', 'decoy'));
  symlinkSync(join(base, 'nested', 'dir'), join(base, 'step'));
  const names = ['internal', 'internal/missing', 'internal/hit', 'file', 'decoy'];
  const stored = { plain: root, absolute: `${base}/step/../repo`, relative: 'step/../repo' };
  for (const [id, target] of Object.entries(stored)) {
    const alias = join(base, `alias-${id}`);
    symlinkSync(target, alias);
    for (const spelling of [alias, `${base}/step/../repo`]) {
      rmSync(join(root, 'internal'), { force: true });
      symlinkSync(`${spelling}/lib`, join(root, 'internal'));
      const namesFile = workspaceFiles({ cwd: spelling, root: spelling });
      assert.deepEqual(names.map((name) => namesFile(name)), [false, false, true, true, false], `${id} ${spelling}`);
    }
  }
});

function directoryProof(cwd: string, root: string = cwd): boolean {
  return workspaceFiles({ cwd, root }).noMultilineChildren();
}

test('a complete source directory has no multiline child, and subdirectories are not walked', async (t) => {
  const { root } = await cacheFixture(t);
  const cwd = join(root, 'tools');
  file(join(cwd, 'own.test.MJS'));
  file(join(cwd, 'notes.txt'));
  file(join(cwd, 'nested', 'hidden\n.js'));
  assert.equal(directoryProof(cwd, root), true);
  assert.equal(directoryProof(`${cwd}/`, root), true);
});

test('a directory without a regular source file proves nothing', async (t) => {
  const { root } = await cacheFixture(t);
  assert.equal(directoryProof(root), false);
  file(join(root, 'notes.txt'));
  mkdirSync(join(root, 'folder.js'));
  assert.equal(directoryProof(root), false);
  file(join(root, 'source.ts'));
  assert.equal(directoryProof(root), true);
});

test('a CR or LF in any child name proves nothing', async (t) => {
  const { root } = await cacheFixture(t);
  for (const [index, name] of ['line\nfeed.js', 'carriage\rreturn.txt', 'folder\n'].entries()) {
    const cwd = join(root, `case-${index}`);
    file(join(cwd, 'source.js'));
    if (name.startsWith('folder')) mkdirSync(join(cwd, name));
    else file(join(cwd, name));
    assert.equal(directoryProof(cwd, root), false, JSON.stringify(name));
  }
});

test('a linked child proves nothing', async (t) => {
  const { root, outside } = await cacheFixture(t);
  file(join(outside, 'external.js'));
  file(join(root, 'target', 'inner.js'));
  const targets = ['../target/inner.js', '../target', join(outside, 'external.js'), 'absent'];
  for (const [index, target] of targets.entries()) {
    const cwd = join(root, `case-${index}`);
    file(join(cwd, 'source.js'));
    symlinkSync(target, join(cwd, 'link'));
    assert.equal(directoryProof(cwd, root), false, target);
  }
});

test('a special child proves nothing', { skip: process.platform === 'win32' }, async (t) => {
  const { root } = await cacheFixture(t);
  file(join(root, 'source.js'));
  execFileSync('mkfifo', [join(root, 'pipe')]);
  assert.equal(directoryProof(root), false);
});

test('only a real directory reached without links or parent steps inside the root is read', async (t) => {
  const { root, outside } = await cacheFixture(t);
  file(join(root, 'real', 'nested', 'source.js'));
  file(join(outside, 'source.js'));
  file(join(root, 'source.js'));
  symlinkSync('real', join(root, 'via'));
  symlinkSync(join('real', 'nested'), join(root, 'leaf'));
  symlinkSync(outside, join(root, 'away'));
  const alias = join(outside, 'alias');
  symlinkSync(root, alias);
  assert.equal(directoryProof(join(root, 'real', 'nested'), root), true);
  for (const cwd of [
    join(root, 'via', 'nested'),
    join(root, 'leaf'),
    join(root, 'away'),
    outside,
    `${root}/real/..`,
    join(root, 'absent'),
    join(root, 'source.js'),
    alias,
  ]) assert.equal(directoryProof(cwd, root), false, cwd);
  assert.equal(directoryProof(alias, alias), false);
  assert.equal(directoryProof(join(alias, 'real', 'nested'), alias), false);
  assert.equal(directoryProof(root, `${root}/real/..`), false);
  assert.equal(workspaceFiles(undefined).noMultilineChildren(), false);
});

test('an unreadable directory proves nothing', { skip: process.getuid === undefined || process.getuid() === 0 }, async (t) => {
  const { root } = await cacheFixture(t);
  file(join(root, 'locked', 'source.js'));
  chmodSync(join(root, 'locked'), 0o000);
  try {
    assert.equal(directoryProof(join(root, 'locked'), root), false);
  } finally {
    chmodSync(join(root, 'locked'), 0o700);
  }
});

test('the directory is read only when asked, and either answer is kept', async (t) => {
  const { root } = await cacheFixture(t);
  const late = join(root, 'late\n.js');
  const files = workspaceFiles({ cwd: root, root });
  file(join(root, 'source.js'));
  assert.equal(files.noMultilineChildren(), true);
  file(late);
  assert.equal(files.noMultilineChildren(), true);
  const refused = workspaceFiles({ cwd: root, root });
  assert.equal(refused.noMultilineChildren(), false);
  unlinkSync(late);
  assert.equal(refused.noMultilineChildren(), false);
});

test('the whole listing and its end must fit in the probes the names left unused', async (t) => {
  const { root } = await cacheFixture(t);
  for (let index = 0; index < 5; index += 1) file(join(root, `source-${index}.js`));
  for (const [spent, proven] of [[249, true], [250, true], [251, false], [256, false]] as const) {
    const files = workspaceFiles({ cwd: root, root });
    for (let index = 0; index < spent; index += 1) files(`absent-${index}`);
    assert.equal(files.noMultilineChildren(), proven, `${spent} probes spent`);
  }
});

test('a directory larger than the whole budget proves nothing and spends all of it', async (t) => {
  const { root } = await cacheFixture(t);
  for (let index = 0; index < 255; index += 1) file(join(root, `source-${index}.js`));
  assert.equal(directoryProof(root), true);
  file(join(root, 'source-255.js'));
  const files = workspaceFiles({ cwd: root, root });
  assert.equal(files.noMultilineChildren(), false);
  assert.equal(files('source-0.js', false), false);
  assert.equal(files('unknown'), true);
});

test('directory reads count against later names and keep earlier answers', async (t) => {
  const { root } = await cacheFixture(t);
  for (let index = 0; index < 5; index += 1) file(join(root, `source-${index}.js`));
  const files = workspaceFiles({ cwd: root, root });
  assert.equal(files('source-0.js'), true);
  assert.equal(files.noMultilineChildren(), true);
  for (let index = 0; index < 249; index += 1) assert.equal(files(`absent-${index}`), false);
  assert.equal(files('source-1.js', false), false);
  assert.equal(files('unknown'), true);
  assert.equal(files('source-0.js', false), true);
  assert.equal(files('absent-0'), false);
  assert.equal(files.noMultilineChildren(), true);
});

test('the reads of a refused directory are charged too', async (t) => {
  const { root } = await cacheFixture(t);
  file(join(root, 'only\n.js'));
  const files = workspaceFiles({ cwd: root, root });
  assert.equal(files.noMultilineChildren(), false);
  for (let index = 0; index < 255; index += 1) assert.equal(files(`absent-${index}`), false);
  assert.equal(files('unknown'), true);
});
