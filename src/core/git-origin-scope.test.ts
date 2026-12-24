import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { readRemoteOriginUrlFast, readRemoteOriginUrlSync } from './git.js';
import { ambientEnv, withAmbientEnv } from './signing-env.js';

const url = 'https://example.org/team/repo.git';
const origin = `[remote "origin"]\n\turl = ${url}\n`;
const include = '[include]\n\tpath = shared\n';
const rewrite = '[url "https://mirror.example.org/"]\n\tinsteadOf = https://example.org/\n';
const benign = '[user]\n\tname = Fixture\n[push]\n\tautoSetupRemote = true\n';

function fixture(t: TestContext, localConfig = '') {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'svega-origin-scope-')));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const repo = join(home, 'repo');
  mkdirSync(join(repo, '.git', 'objects'), { recursive: true });
  writeFileSync(join(repo, '.git', 'HEAD'), 'ref: refs/heads/main\n');
  writeFileSync(join(repo, '.git', 'config'), `[core]\n\tbare = false\n${localConfig}`);
  const write = (name: string, text: string): string => {
    const path = join(home, name);
    mkdirSync(join(path, '..'), { recursive: true });
    writeFileSync(path, text);
    return path;
  };
  const read = async (overrides: NodeJS.ProcessEnv = {}, answer: string | Error = url) => {
    const env: NodeJS.ProcessEnv = { HOME: home, GIT_CONFIG_NOSYSTEM: '1', ...overrides };
    const queriedWithEnv: boolean[] = [];
    const runner = async (): Promise<string> => {
      queriedWithEnv.push(ambientEnv() === env);
      if (answer instanceof Error) throw answer;
      return `${answer}\n`;
    };
    return {
      sync: withAmbientEnv(env, () => readRemoteOriginUrlSync(repo, home)),
      fast: await readRemoteOriginUrlFast(repo, home, env, { runner }),
      queriedWithEnv,
    };
  };
  return { home, write, read };
}

const unknown = { sync: undefined, fast: url, queriedWithEnv: [true] };
const absent = { sync: '', fast: '', queriedWithEnv: [] };

for (const [name, text] of Object.entries({ origin, include, rewrite })) {
  test(`a global ${name} section leaves an empty local origin unknown`, async (t) => {
    const { write, read } = fixture(t);
    write('.gitconfig', text);
    assert.deepEqual(await read(), unknown);
  });

  test(`a system ${name} section leaves an empty local origin unknown`, async (t) => {
    const { write, read } = fixture(t);
    const system = write('system', text);
    for (const noSystem of [undefined, '', '0', 'false', 'no', 'off']) {
      assert.deepEqual(await read({ GIT_CONFIG_NOSYSTEM: noSystem, GIT_CONFIG_SYSTEM: system }), unknown);
    }
    assert.deepEqual(await read({ GIT_CONFIG_NOSYSTEM: 'true', GIT_CONFIG_SYSTEM: system }), absent);
  });
}

test('XDG and explicit global files decide which global inputs count', async (t) => {
  const { home, write, read } = fixture(t);
  write('.config/git/config', include);
  write('xdg/git/config', include);
  const clean = write('clean', benign);
  assert.deepEqual(await read(), unknown);
  assert.deepEqual(await read({ XDG_CONFIG_HOME: '' }), unknown);
  assert.deepEqual(await read({ XDG_CONFIG_HOME: join(home, 'xdg') }), unknown);
  assert.deepEqual(await read({ XDG_CONFIG_HOME: join(home, 'none') }), absent);
  assert.deepEqual(await read({ GIT_CONFIG_GLOBAL: clean }), absent);
  assert.deepEqual(await read({ GIT_CONFIG_GLOBAL: '/dev/null' }), absent);
  assert.deepEqual(await read({ GIT_CONFIG_GLOBAL: join(home, 'xdg', 'git', 'config') }), unknown);
});

test('an input that cannot be read as a file is not treated as empty', async (t) => {
  const { home, read } = fixture(t);
  assert.deepEqual(await read({ GIT_CONFIG_GLOBAL: home }), unknown);
  assert.deepEqual(await read({ GIT_CONFIG_GLOBAL: 'relative-config' }), unknown);
  assert.deepEqual(await read({ GIT_CONFIG_NOSYSTEM: '0', GIT_CONFIG_SYSTEM: home }), unknown);
});

test('a different HOME in the environment is consulted alongside the given home', async (t) => {
  const { home, write, read } = fixture(t);
  write('other/.gitconfig', origin);
  assert.deepEqual(await read({ HOME: join(home, 'other') }), unknown);
});

test('a GIT_CONFIG file selected in the environment is left to Git', async (t) => {
  const { home, read } = fixture(t);
  assert.deepEqual(await read({ GIT_CONFIG: join(home, 'selected') }), unknown);
});

test('explicit repository overrides are left to Git', async (t) => {
  const { home, read } = fixture(t);
  assert.deepEqual(await read({ GIT_DIR: join(home, 'elsewhere') }), unknown);
});

test('config edits are seen by the next read', async (t) => {
  const { write, read } = fixture(t);
  const system = write('system', benign);
  const env = { GIT_CONFIG_NOSYSTEM: '0', GIT_CONFIG_SYSTEM: system };
  assert.deepEqual(await read(env), absent);
  write('system', include);
  assert.deepEqual(await read(env), unknown);
  write('system', benign);
  assert.deepEqual(await read(env), absent);
});

for (const header of ['[remote "origin"] # primary', `[remote "origin"] url = ${url}`, '[remote "ori\\gin"]']) {
  test(`a local section header the reader cannot parse stays unknown: ${header}`, async (t) => {
    const { read } = fixture(t, `${header}\n\turl = ${url}\n`);
    assert.deepEqual(await read(), unknown);
  });
}

test('benign configuration answers without querying Git', async (t) => {
  const without = fixture(t);
  without.write('.gitconfig', benign);
  assert.deepEqual(await without.read(), absent);
  const withOrigin = fixture(t, origin);
  withOrigin.write('.gitconfig', benign);
  assert.deepEqual(await withOrigin.read(), { sync: url, fast: url, queriedWithEnv: [] });
});

test('Git confirming that no origin exists yields an empty origin', async (t) => {
  const { write, read } = fixture(t);
  write('.gitconfig', include);
  const missing = Object.assign(new Error('Command failed: git config'), { code: 1 });
  assert.deepEqual(await read({}, missing), { sync: undefined, fast: '', queriedWithEnv: [true] });
});
