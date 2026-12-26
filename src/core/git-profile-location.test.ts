import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { tryCommitAllLooseSync, tryExecGitSyncInProcess, tryIsWorktreeCleanAtHeadSync } from './git.js';
import { withAmbientEnv } from './signing-env.js';

const isolated: NodeJS.ProcessEnv = {
  PATH: process.env.PATH,
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_ATTR_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 'Test User',
  GIT_AUTHOR_EMAIL: 'test@localhost',
  GIT_COMMITTER_NAME: 'Test User',
  GIT_COMMITTER_EMAIL: 'test@localhost',
};
const readsGlobal = { GIT_CONFIG_GLOBAL: undefined };
const ignoreRule = 'new.txt\n';
const convertsLines = '[core]\n\tautocrlf = true\n';

function put(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

function createRepo(t: TestContext): { readonly root: string; readonly repo: string } {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'svega-profile-location-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, 'repo');
  mkdirSync(repo);
  assert.notEqual(tryExecGitSyncInProcess(repo, ['init', '-q', '-b', 'main'], isolated), undefined);
  writeFileSync(join(repo, 'tracked.txt'), 'first\n');
  assert.ok(withAmbientEnv(isolated, () => tryCommitAllLooseSync(repo, { message: 'Start' })));
  return { root, repo };
}

function stored(repo: string) {
  return {
    index: readFileSync(join(repo, '.git', 'index')),
    objects: readdirSync(join(repo, '.git', 'objects'), { recursive: true }).map(String).sort(),
  };
}

function add(repo: string, settings: NodeJS.ProcessEnv, ...args: string[]): string | undefined {
  return tryExecGitSyncInProcess(repo, ['add', ...args], { ...isolated, ...settings });
}

test('user ignore files hand adds to native Git while global settings are disabled', (t) => {
  const { root, repo } = createRepo(t);
  const at = (...parts: string[]) => join(root, ...parts);
  put(at('home', '.config', 'git', 'ignore'), ignoreRule);
  put(at('xdg', 'git', 'ignore'), ignoreRule);
  writeFileSync(join(repo, 'tracked.txt'), 'second\n');
  writeFileSync(join(repo, 'new.txt'), 'new\n');
  const before = stored(repo);
  const locations: Readonly<Record<string, NodeJS.ProcessEnv>> = {
    'home folder': { HOME: at('home') },
    'home behind an empty XDG folder': { HOME: at('home'), XDG_CONFIG_HOME: '' },
    'XDG folder without a home': { XDG_CONFIG_HOME: at('xdg') },
    'XDG folder before a clean home': { HOME: at('clean'), XDG_CONFIG_HOME: at('xdg') },
    'relative XDG folder': { HOME: at('clean'), XDG_CONFIG_HOME: '../xdg' },
  };
  for (const [location, settings] of Object.entries(locations)) {
    for (const args of [['-A'], ['--', 'new.txt'], ['-f', '--', 'new.txt'], ['--', 'tracked.txt']]) {
      assert.equal(add(repo, settings, ...args), undefined, `${location}: ${args.join(' ')}`);
    }
    assert.deepEqual(stored(repo), before, location);
  }
});

test('settings without an applicable user ignore file keep adds in process', (t) => {
  const { root, repo } = createRepo(t);
  const at = (...parts: string[]) => join(root, ...parts);
  put(at('home', '.config', 'git', 'ignore'), ignoreRule);
  const locations: Readonly<Record<string, NodeJS.ProcessEnv>> = {
    'no profile': {},
    'clean home': { HOME: at('clean') },
    'clean home with global settings': { HOME: at('clean'), ...readsGlobal },
    'clean XDG folder before the home': { HOME: at('home'), XDG_CONFIG_HOME: at('xdg') },
  };
  for (const [location, settings] of Object.entries(locations)) {
    const before = stored(repo);
    writeFileSync(join(repo, 'new.txt'), `${location}\n`);
    assert.equal(add(repo, settings, '-A'), '', location);
    assert.notDeepEqual(stored(repo), before, location);
  }
});

test('profile folders spelled through a directory link are read where the system finds them', (t) => {
  const { root, repo } = createRepo(t);
  const folders = [join(root, 'profile'), join(root, 'deep', 'profile')];
  for (const folder of folders) put(join(folder, 'where'), folder);
  mkdirSync(join(root, 'deep', 'inner'));
  symlinkSync(join(root, 'deep', 'inner'), join(root, 'alias'), 'junction');
  const spelled = `${root}/alias/../profile`;
  const used = readFileSync(`${spelled}/where`, 'utf8');
  const unused = folders.find((folder) => folder !== used);
  assert.ok(unused !== undefined && folders.includes(used));

  const home = { HOME: spelled };
  const xdg = { HOME: join(root, 'clean'), XDG_CONFIG_HOME: spelled };
  const cases: readonly (readonly [string, NodeJS.ProcessEnv, string, string])[] = [
    ['home config', { ...home, ...readsGlobal }, '.gitconfig', convertsLines],
    ['home fallback config', { ...home, ...readsGlobal }, '.config/git/config', convertsLines],
    ['home ignore', { ...home, ...readsGlobal }, '.config/git/ignore', ignoreRule],
    ['home ignore with global settings disabled', home, '.config/git/ignore', ignoreRule],
    ['XDG config', { ...xdg, ...readsGlobal }, 'git/config', convertsLines],
    ['XDG ignore', { ...xdg, ...readsGlobal }, 'git/ignore', ignoreRule],
    ['XDG ignore with global settings disabled', xdg, 'git/ignore', ignoreRule],
  ];
  for (const [name, settings, file, text] of cases) {
    writeFileSync(join(repo, 'new.txt'), `${name}\n`);
    const before = stored(repo);
    put(join(used, file), text);
    assert.equal(add(repo, settings, '-A'), undefined, name);
    assert.deepEqual(stored(repo), before, name);
    rmSync(join(used, file));
    put(join(unused, file), text);
    assert.equal(add(repo, settings, '-A'), '', `${name} in the unrelated folder`);
    rmSync(join(unused, file));
  }
});

test('an uncertain or present user ignore file leaves tracked-only clean checks in process', (t) => {
  const { root, repo } = createRepo(t);
  put(join(root, 'xdg', 'git', 'ignore'), ignoreRule);
  const locations: Readonly<Record<string, string>> = {
    relative: '../xdg',
    present: join(root, 'xdg'),
    unusable: join(root, 'x'.repeat(5000)),
  };
  for (const [location, folder] of Object.entries(locations)) {
    const env = { ...isolated, XDG_CONFIG_HOME: folder };
    assert.equal(withAmbientEnv(env, () => tryIsWorktreeCleanAtHeadSync(repo)), true, location);
  }
});
