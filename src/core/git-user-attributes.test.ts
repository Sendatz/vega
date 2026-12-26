import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import {
  tryCommitAllLooseSync, tryExecGitSyncInProcess, tryWriteSnapshotTreeAndIndexInProcess, tryWriteSnapshotTreeInProcess,
} from './git.js';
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
const rule = '*.txt text eol=lf\n';

const commitTracked = (repo: string) => tryExecGitSyncInProcess(repo, ['commit', '-q', '-a', '-m', 'Save']);
const addAll = (repo: string) => tryExecGitSyncInProcess(repo, ['add', '-A']);
const writes: Readonly<Record<string, (repo: string) => unknown>> = {
  addAll,
  addPath: (repo) => tryExecGitSyncInProcess(repo, ['add', '--', 'tracked.txt']),
  addUpdates: (repo) => tryExecGitSyncInProcess(repo, ['add', '-u']),
  snapshot: tryWriteSnapshotTreeInProcess,
  snapshotIndex: (repo) => tryWriteSnapshotTreeAndIndexInProcess(repo, join(repo, '.git', 'index')),
  commitTree: (repo) => tryCommitAllLooseSync(repo, { message: 'Save' }),
  commitTracked,
  commitTrackedBesideNew: (repo) => {
    writeFileSync(join(repo, 'new.txt'), 'new\r\n');
    const result = commitTracked(repo);
    rmSync(join(repo, 'new.txt'));
    return result;
  },
};

function put(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

function createRepo(t: TestContext): { readonly root: string; readonly repo: string } {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'svega-user-attributes-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, 'repo');
  mkdirSync(repo);
  assert.notEqual(tryExecGitSyncInProcess(repo, ['init', '-q', '-b', 'main'], isolated), undefined);
  writeFileSync(join(repo, 'tracked.txt'), 'first\r\n');
  assert.ok(withAmbientEnv(isolated, () => tryCommitAllLooseSync(repo, { message: 'Start' })));
  return { root, repo };
}

function stored(repo: string) {
  const gitDir = join(repo, '.git');
  return {
    index: readFileSync(join(gitDir, 'index')),
    head: readFileSync(join(gitDir, 'refs', 'heads', 'main'), 'utf8'),
    objects: readdirSync(join(gitDir, 'objects'), { recursive: true }).map(String).sort(),
  };
}

test('user attributes in any location hand every content write to native Git before anything is stored', async (t) => {
  const { root, repo } = createRepo(t);
  writeFileSync(join(repo, 'tracked.txt'), 'second\r\n');
  const before = stored(repo);
  const at = (...parts: string[]) => join(root, ...parts);
  const custom = `[core]\n\tattributesFile = ${JSON.stringify(at('rules'))}\n`;
  put(at('rules'), rule);
  put(at('home', '.config', 'git', 'attributes'), rule);
  put(at('xdg', 'git', 'attributes'), rule);
  put(at('custom', '.gitconfig'), custom);
  put(at('nested', '.gitconfig'), '[include]\n\tpath = more\n');
  put(at('nested', 'more'), custom);
  put(at('fallback', '.config', 'git', 'config'), custom);
  const readsGlobal = { GIT_CONFIG_GLOBAL: undefined };

  const locations: Readonly<Record<string, NodeJS.ProcessEnv>> = {
    'home with both config files disabled': { HOME: at('home') },
    'home with only system config disabled': { HOME: at('home'), ...readsGlobal },
    'home behind an empty XDG folder': { HOME: at('home'), XDG_CONFIG_HOME: '' },
    'explicit XDG folder without a home': { XDG_CONFIG_HOME: at('xdg') },
    'XDG folder relative to the worktree': { HOME: at('clean'), XDG_CONFIG_HOME: '../xdg' },
    'custom file from the home config': { HOME: at('custom'), ...readsGlobal },
    'custom file from an included config': { HOME: at('nested'), ...readsGlobal },
    'custom file behind an empty XDG folder': { HOME: at('fallback'), XDG_CONFIG_HOME: '', ...readsGlobal },
  };
  for (const [location, settings] of Object.entries(locations)) {
    for (const [name, write] of Object.entries(writes)) {
      assert.equal(await withAmbientEnv({ ...isolated, ...settings }, () => write(repo)), undefined, `${location}: ${name}`);
    }
    assert.deepEqual(stored(repo), before, location);
  }
});

test('clean user settings keep every content write in process', async (t) => {
  const { root, repo } = createRepo(t);
  const env = { ...isolated, HOME: join(root, 'home'), XDG_CONFIG_HOME: join(root, 'xdg') };
  for (const [name, write] of Object.entries(writes)) {
    writeFileSync(join(repo, 'tracked.txt'), `${name}\r\n`);
    assert.notEqual(await withAmbientEnv(env, () => write(repo)), undefined, name);
  }
});

test('included user settings hand content writes to native Git even after the included file changes', async (t) => {
  const { root, repo } = createRepo(t);
  const env = { ...isolated, HOME: join(root, 'home'), GIT_CONFIG_GLOBAL: undefined };
  const config = join(root, 'home', '.gitconfig');
  const included = join(root, 'home', 'included');
  const plain = '[user]\n\tname = Test User\n';
  const custom = `[core]\n\tattributesFile = ${JSON.stringify(join(root, 'rules'))}\n`;
  put(join(root, 'rules'), 'tracked text eol=lf\n*.txt text eol=lf\n');
  put(config, plain);
  assert.equal(withAmbientEnv(env, () => addAll(repo)), '', 'settings without includes');

  writeFileSync(join(repo, 'tracked.txt'), 'second\r\n');
  const before = stored(repo);
  const states: readonly (readonly [string, string, string])[] = [
    ['trailing comment', '[include]\n\tpath = included # local\n', custom],
    ['plain dependency', '[include]\n\tpath = included\n', plain],
    ['changed dependency', '[include]\n\tpath = included\n', custom],
    ['conditional include', '[includeIf "gitdir:**"]\n\tpath = included\n', custom],
  ];
  for (const [state, parent, child] of states) {
    if (readFileSync(config, 'utf8') !== parent) put(config, parent);
    put(included, child);
    for (const [name, write] of Object.entries(writes)) {
      assert.equal(await withAmbientEnv(env, () => write(repo)), undefined, `${state}: ${name}`);
    }
    assert.deepEqual(stored(repo), before, state);
  }

  put(included, plain);
  const disabled = {
    ...env, GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'core.attributesFile', GIT_CONFIG_VALUE_0: '/dev/null',
  };
  put(config, '[include]\n\tpath = included\n');
  assert.equal(withAmbientEnv(disabled, () => addAll(repo)), '', 'disabled attributes');
});

test('active or invalid inline settings hand content writes to native Git', async (t) => {
  const { root, repo } = createRepo(t);
  writeFileSync(join(repo, 'tracked.txt'), 'second\r\n');
  put(join(root, 'rules'), rule);
  const before = stored(repo);
  const disabled = { GIT_CONFIG_KEY_0: 'core.attributesFile', GIT_CONFIG_VALUE_0: '/dev/null' };
  const settings: Readonly<Record<string, NodeJS.ProcessEnv>> = {
    'active attributes': { ...disabled, GIT_CONFIG_COUNT: '1', GIT_CONFIG_VALUE_0: join(root, 'rules') },
    'count above the bound': { ...disabled, GIT_CONFIG_COUNT: '17' },
    'fractional count': { ...disabled, GIT_CONFIG_COUNT: '1.5' },
  };
  for (const [setting, inline] of Object.entries(settings)) {
    for (const write of [addAll, tryWriteSnapshotTreeInProcess]) {
      assert.equal(await withAmbientEnv({ ...isolated, ...inline }, () => write(repo)), undefined, `${setting}: ${write.name}`);
    }
    assert.deepEqual(stored(repo), before, setting);
  }
});

test('an attributes file named in repository settings hands content writes to native Git', async (t) => {
  const { root, repo } = createRepo(t);
  const config = join(repo, '.git', 'config');
  const base = readFileSync(config, 'utf8');
  const rules = JSON.stringify(join(root, 'rules'));
  put(join(root, 'rules'), rule);
  writeFileSync(join(repo, 'tracked.txt'), 'second\r\n');
  const before = stored(repo);
  for (const setting of [`[core]\n\tattributesFile = ${rules}\n`, `[core] attributesFile = ${rules}\n`]) {
    writeFileSync(config, `${base}${setting}`);
    for (const write of [commitTracked, addAll, tryWriteSnapshotTreeInProcess]) {
      assert.equal(await withAmbientEnv(isolated, () => write(repo)), undefined, `${setting}: ${write.name}`);
    }
    assert.deepEqual(stored(repo), before, setting);
  }
  for (const setting of ['[core] attributesFile = /dev/null\n', '[core]\n\tpager = cat\n']) {
    writeFileSync(config, `${base}${setting}`);
    writeFileSync(join(repo, 'tracked.txt'), `${setting}\r\n`);
    assert.equal(await withAmbientEnv(isolated, () => writes.commitTrackedBesideNew?.(repo)), '', setting);
  }
});

test('an attributes file named in worktree settings hands content writes to native Git', async (t) => {
  const { root, repo } = createRepo(t);
  const config = join(repo, '.git', 'config');
  put(join(root, 'rules'), rule);
  put(join(repo, '.git', 'config.worktree'), `[core]\n\tattributesFile = ${JSON.stringify(join(root, 'rules'))}\n`);
  writeFileSync(config, `${readFileSync(config, 'utf8')}[extensions]\n\tworktreeConfig = true\n`);
  writeFileSync(join(repo, 'tracked.txt'), 'second\r\n');
  const before = stored(repo);
  for (const [name, write] of Object.entries(writes)) {
    assert.equal(await withAmbientEnv(isolated, () => write(repo)), undefined, name);
  }
  assert.deepEqual(stored(repo), before);
  const disabled = {
    ...isolated, GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'core.attributesFile', GIT_CONFIG_VALUE_0: '/dev/null',
  };
  assert.equal(withAmbientEnv(disabled, () => addAll(repo)), '', 'disabled attributes');
});

test('relative attribute folders start from the real worktree behind a directory link', (t) => {
  const { root, repo } = createRepo(t);
  const link = join(root, 'elsewhere', 'deep', 'link');
  mkdirSync(dirname(link), { recursive: true });
  symlinkSync(repo, link, 'junction');
  put(join(root, 'xdg', 'git', 'attributes'), rule);
  put(join(root, 'elsewhere', 'deep', 'xdg', 'git', 'attributes'), rule);
  writeFileSync(join(repo, 'tracked.txt'), 'second\r\n');
  const env = { ...isolated, XDG_CONFIG_HOME: '../xdg' };
  const before = stored(repo);
  assert.equal(withAmbientEnv(env, () => commitTracked(link)), undefined);
  assert.deepEqual(stored(repo), before);
  rmSync(join(root, 'xdg', 'git', 'attributes'));
  assert.equal(withAmbientEnv(env, () => commitTracked(link)), '', 'folder beside the link is unrelated');
});

test('an attributes file disabled through the environment shadows user attributes', (t) => {
  const { root, repo } = createRepo(t);
  put(join(root, 'home', '.config', 'git', 'attributes'), rule);
  const env = {
    ...isolated, HOME: join(root, 'home'),
    GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'core.attributesFile', GIT_CONFIG_VALUE_0: '/dev/null',
  };
  for (const write of [addAll, commitTracked]) {
    writeFileSync(join(repo, 'tracked.txt'), `${write.name}\r\n`);
    assert.equal(withAmbientEnv(env, () => write(repo)), '', write.name);
  }
});
