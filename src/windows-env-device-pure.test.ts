import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { isUnsafeWindowsEntry, isUnsafeWindowsFilename } from './core/git.js';
import { assertSafeTarListing } from './core/pack-sources.js';
import { isBareCommandMissingOnWindows } from './runners/work.js';

const unsafeNames = [
  'CON', 'con.txt', 'PRN', 'aux  .md', 'nul .txt', 'NUL', 'CONIN$', 'conin$.txt', 'CONOUT$', 'conout$.log',
  'COM1', 'com0.txt', 'COM\u00b9', 'COM\u00b2', 'COM\u00b3.txt', 'LPT9', 'LPT\u00b9', 'LPT\u00b2', 'lpt\u00b3 .md',
  '.git', '.GIT', '.git .x', 'file:ads', 'PROGRA~1', 'trailing.', 'trailing ', 'a\\b', 'a\u0001',
];
const safeNames = [
  'config.ts', 'console.js', 'con_1.ts', 'com10.ts', 'lpt10.ts', 'conin.ts', 'conout.ts', 'pruned.ts', 'nullable.ts',
  'auxiliary.md', 'com.ts', 'COM\u2074', 'my con.txt', '.gitignore', '.github', 'svega-pack.json', '\u8868.md',
];

const realPlatform = process.platform;
const platformRestoringContexts = new WeakSet<TestContext>();

function setPlatform(t: TestContext, value: NodeJS.Platform): void {
  if (!platformRestoringContexts.has(t)) {
    platformRestoringContexts.add(t);
    t.after(() => Object.defineProperty(process, 'platform', { value: realPlatform }));
  }
  Object.defineProperty(process, 'platform', { value });
}

test('a bare command is found through every PATH spelling in a mixed Windows environment', (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'svega-mixed-path-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const [cwd, empty, bin] = [join(root, 'repo'), join(root, 'empty'), join(root, 'bin')];
  for (const dir of [cwd, empty, bin]) mkdirSync(dir);
  writeFileSync(join(bin, 'customtool.exe'), '');
  const missing = (env: NodeJS.ProcessEnv, command = 'customtool') => isBareCommandMissingOnWindows(command, cwd, env);
  for (const env of [{ Path: empty, PATH: bin }, { PATH: empty, Path: bin }, { Path: bin }, { PATH: bin }, { Path: undefined, PATH: bin }, { Path: '', PATH: bin }]) {
    assert.equal(missing(env), false, JSON.stringify(env));
    assert.equal(missing(env, 'absent'), true, JSON.stringify(env));
  }
  for (const env of [{ Path: empty, PATH: empty }, { PATH: '' }]) assert.equal(missing(env), true, JSON.stringify(env));
  for (const env of [{}, { PATH: undefined }, { PATHEXT: bin }]) assert.equal(missing(env), false, JSON.stringify(env));
});

test('reserved Windows device names are unsafe on every platform and similar names are not', (t) => {
  for (const name of unsafeNames) assert.equal(isUnsafeWindowsFilename(name), true, JSON.stringify(name));
  for (const name of safeNames) assert.equal(isUnsafeWindowsFilename(name), false, JSON.stringify(name));
  setPlatform(t, 'linux');
  assert.equal(isUnsafeWindowsEntry('CONOUT$'), false);
  setPlatform(t, 'win32');
  assert.equal(isUnsafeWindowsEntry('CONOUT$'), true);
});

test('pack archives that name Windows devices or streams are refused on Windows before extraction', (t) => {
  const unsafeEntries = ['CONOUT$', './rules/nul .txt', 'rules/COM\u00b9', 'rules/COM\\302\\271', 'rules\\\\CON', 'NUL/x.md', 'rules/a.md:ads'];
  setPlatform(t, 'win32');
  for (const eol of ['\n', '\r\n']) {
    const listing = (...names: string[]) => ['./', './rules/', ...names, ''].join(eol);
    for (const entry of unsafeEntries) assert.throws(() => assertSafeTarListing(listing('./ok.md', entry)), /unsafe on Windows/, entry);
    assert.doesNotThrow(() => assertSafeTarListing(listing(...safeNames.map((name) => `./rules/${name}`), 'rules/\\350\\241\\250.md')));
    for (const entry of ['../x', '/x', 'a/..']) assert.throws(() => assertSafeTarListing(listing(entry)), /escapes the policy pack/, entry);
  }
  setPlatform(t, 'linux');
  assert.doesNotThrow(() => assertSafeTarListing(unsafeEntries.join('\n')));
});

test('the real platform is restored after a test switches platforms more than once', async (t) => {
  for (const platforms of [['win32', 'linux'], ['linux', 'win32']] as const) {
    await t.test(platforms.join(' then '), (subtest) => {
      for (const platform of platforms) {
        setPlatform(subtest, platform);
        assert.equal(process.platform, platform);
      }
    });
    assert.equal(process.platform, realPlatform);
  }
});
