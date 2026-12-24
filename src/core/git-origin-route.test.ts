import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { deflateSync } from 'node:zlib';
import { tryExecGitSyncInProcess } from './git.js';
import { ambientEnv } from './signing-env.js';

const benign = '[user]\n\tname = Fixture\n[push]\n\tautoSetupRemote = true\n';
const identity = 'Fixture <fixture@example.invalid> 1700000000 +0000';
const gitPath = (path: string): string => path.replaceAll('\\', '/');

function fixture(t: TestContext) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'svega-origin-route-')));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const work = join(home, 'work');
  const configured = gitPath(join(home, 'configured.git'));
  const other = gitPath(join(home, 'other.git'));
  const write = (name: string, text: string | Buffer): string => {
    const path = join(home, name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
    return path;
  };
  const object = (repo: string, type: string, body: string): string => {
    const raw = Buffer.from(`${type} ${Buffer.byteLength(body)}\0${body}`);
    const oid = createHash('sha1').update(raw).digest('hex');
    write(join(repo, 'objects', oid.slice(0, 2), oid.slice(2)), deflateSync(raw));
    return oid;
  };
  const commit = (repo: string, message: string): string => {
    const tree = object(repo, 'tree', '');
    return object(repo, 'commit', `tree ${tree}\nauthor ${identity}\ncommitter ${identity}\n\n${message}\n`);
  };
  const localConfig = (extra = ''): string =>
    write('work/.git/config', `[core]\n\tbare = false\n[remote "origin"]\n\turl = ${configured}\n${extra}`);
  for (const gitDir of ['work/.git', 'configured.git', 'other.git']) {
    write(`${gitDir}/HEAD`, 'ref: refs/heads/main\n');
    mkdirSync(join(home, gitDir, 'refs', 'heads'), { recursive: true });
  }
  for (const bare of ['configured.git', 'other.git']) write(`${bare}/config`, '[core]\n\tbare = true\n');
  localConfig();
  const pushed = commit('work/.git', 'local');
  const fetched = commit('configured.git', 'remote');
  write('configured.git/refs/heads/main', `${fetched}\n`);
  const run = (args: readonly string[], overrides: NodeJS.ProcessEnv): string | undefined =>
    tryExecGitSyncInProcess(work, args, { PATH: ambientEnv().PATH, HOME: home, GIT_CONFIG_NOSYSTEM: '1', ...overrides });
  const written = (path: string): boolean => existsSync(join(home, path));
  const push = (overrides: NodeJS.ProcessEnv = {}) => {
    const out = run(['-c', 'core.hooksPath=/dev/null', 'push', 'origin', `${pushed}:refs/heads/topic`], overrides);
    return {
      out,
      configured: written('configured.git/refs/heads/topic')
        || written(`configured.git/objects/${pushed.slice(0, 2)}/${pushed.slice(2)}`),
      tracking: written('work/.git/refs/remotes/origin/topic'),
    };
  };
  const fetch = (overrides: NodeJS.ProcessEnv = {}) => {
    const out = run(['fetch', 'origin'], overrides);
    return {
      out,
      copied: written(`work/.git/objects/${fetched.slice(0, 2)}/${fetched.slice(2)}`),
      tracking: written('work/.git/refs/remotes/origin/main') || written('work/.git/FETCH_HEAD'),
    };
  };
  const rewrite = `[url "${other}"]\n\tinsteadOf = ${configured}\n`;
  const pushRewrite = `[url "${other}"]\n\tpushInsteadOf = ${configured}\n`;
  const pushUrl = `[remote "origin"]\n\tpushurl = ${other}\n`;
  return { home, configured, other, fetched, write, localConfig, push, fetch, rewrite, pushRewrite, pushUrl };
}

const pushLeftToGit = { out: undefined, configured: false, tracking: false };
const fetchLeftToGit = { out: undefined, copied: false, tracking: false };
const pushedInProcess = { out: '', configured: true, tracking: true };
const fetchedInProcess = { out: '', copied: true, tracking: true };

test('a plain local origin is pushed and fetched in process', (t) => {
  const f = fixture(t);
  f.write('.gitconfig', benign);
  assert.deepEqual(f.push(), pushedInProcess);
  assert.deepEqual(f.fetch(), fetchedInProcess);
  assert.equal(readFileSync(join(f.home, 'work/.git/refs/remotes/origin/main'), 'utf8'), `${f.fetched}\n`);
});

for (const name of ['rewrite', 'pushRewrite', 'pushUrl'] as const) {
  test(`a shared ${name} setting leaves push to Git before anything is written`, (t) => {
    const f = fixture(t);
    const shared = f.write('shared', f[name]);
    assert.deepEqual(f.push({ GIT_CONFIG_GLOBAL: shared }), pushLeftToGit);
    assert.deepEqual(f.push({ GIT_CONFIG_NOSYSTEM: '0', GIT_CONFIG_SYSTEM: shared }), pushLeftToGit);
    f.write('.config/git/config', f[name]);
    assert.deepEqual(f.push(), pushLeftToGit);
  });
}

test('a shared insteadOf leaves fetch to Git before anything is written', (t) => {
  const f = fixture(t);
  const shared = f.write('shared', f.rewrite);
  assert.deepEqual(f.fetch({ GIT_CONFIG_GLOBAL: shared }), fetchLeftToGit);
  assert.deepEqual(f.fetch({ GIT_CONFIG_NOSYSTEM: '0', GIT_CONFIG_SYSTEM: shared }), fetchLeftToGit);
  f.write('.gitconfig', f.rewrite);
  assert.deepEqual(f.fetch(), fetchLeftToGit);
});

for (const header of ['include', 'includeIf "gitdir:**"']) {
  test(`a shared [${header}] leaves push and fetch to Git`, (t) => {
    const f = fixture(t);
    f.write('.gitconfig', `[${header}]\n\tpath = ${gitPath(f.write('included', f.rewrite))}\n`);
    assert.deepEqual(f.push(), pushLeftToGit);
    assert.deepEqual(f.fetch(), fetchLeftToGit);
  });
}

test('a local push URL in any spelling leaves push to Git', (t) => {
  const f = fixture(t);
  for (const extra of [
    `\tpushurl = ${f.other}\n`,
    `\tpushurl = ${f.configured}\n\tpushurl = ${f.other}\n`,
    `\tPushURL="${f.other}"\n`,
    `\tpushUrl = \\\n${f.other}\n`,
    `[core]\n\tquotepath = false\n[Remote "origin"]\n\tpushurl=${f.other} # mirror\n`,
    `[remote "origin"] pushurl = ${f.other}\n`,
    '\tpushurl\n',
  ]) {
    f.localConfig(extra);
    assert.deepEqual(f.push(), pushLeftToGit, extra.replaceAll(gitPath(f.home), ''));
  }
});

test('a local push URL does not stop an in-process fetch', (t) => {
  const f = fixture(t);
  f.localConfig(`\tpushurl = ${f.other}\n`);
  assert.deepEqual(f.fetch(), fetchedInProcess);
});
