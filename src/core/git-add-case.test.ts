import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { tryExecGitSyncInProcess } from './git.js';

type IgnoreCase = 'true' | 'false' | 'absent';

const env: NodeJS.ProcessEnv = {
  PATH: process.env.PATH,
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_ATTR_NOSYSTEM: '1',
};
const settings: readonly IgnoreCase[] = ['true', 'false', 'absent'];

function add(repo: string, ...args: string[]): string | undefined {
  return tryExecGitSyncInProcess(repo, ['add', ...args], env);
}

function init(dir: string): void {
  assert.notEqual(tryExecGitSyncInProcess(dir, ['init', '-q', '-b', 'main'], env), undefined);
}

function makeRepo(t: TestContext): string {
  const repo = realpathSync(mkdtempSync(join(tmpdir(), 'svega-add-case-')));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  init(repo);
  writeFileSync(join(repo, 'valid.txt'), 'valid\n');
  return repo;
}

function setIgnoreCase(repo: string, value: IgnoreCase): void {
  const path = join(repo, '.git', 'config');
  const config = readFileSync(path, 'utf8').replace(/^\s*ignorecase = .*\n/m, '');
  writeFileSync(path, value === 'absent' ? config : config.replace('[core]\n', `[core]\n\tignorecase = ${value}\n`));
}

function stored(repo: string) {
  return {
    index: readFileSync(join(repo, '.git', 'index')),
    objects: readdirSync(join(repo, '.git', 'objects'), { recursive: true }).map(String).sort(),
  };
}

function respell(dir: string, from: string, to: string): void {
  renameSync(join(dir, from), join(dir, 'respelling'));
  renameSync(join(dir, 'respelling'), join(dir, to));
}

for (const setting of settings) {
  test(`paths spelled in another letter case decline before any write with ignorecase ${setting}`, (t) => {
    const repo = makeRepo(t);
    setIgnoreCase(repo, setting);
    mkdirSync(join(repo, 'Folder'));
    const untracked = ['Case.txt', 'lower.txt', '.Hidden', 'Folder/new.txt'];
    for (const path of ['Folder/known.txt', ...untracked]) writeFileSync(join(repo, path), `${path}\n`);
    assert.equal(add(repo, '--', 'valid.txt', 'Folder/known.txt'), '');
    writeFileSync(join(repo, 'valid.txt'), 'changed after staging\n');

    const refuseAll = (requests: readonly (readonly string[])[]): void => {
      const before = stored(repo);
      for (const args of requests) assert.equal(add(repo, ...args), undefined, args.join(' '));
      assert.deepEqual(stored(repo), before);
    };
    refuseAll([
      ['--', 'valid.txt', 'case.txt'],
      ['--', 'LOWER.txt'],
      ['-f', 'folder/new.txt'],
      ['--', 'VALID.txt'],
    ]);

    assert.equal(add(repo, '--', ...untracked), '');
    const { index } = stored(repo);
    for (const path of untracked) assert.ok(index.includes(path), path);

    respell(repo, 'Case.txt', 'case.txt');
    respell(repo, 'Folder', 'folder');
    refuseAll([
      ['--', 'valid.txt', 'case.txt'],
      ['--', 'folder/new.txt'],
    ]);
  });
}

const respelledRequests: readonly (readonly [IgnoreCase, ...string[]])[] = [
  ['true', '--', 'deps'],
  ['true', '--', 'deps/LIB'],
  ['false', '--', 'valid.txt', 'deps'],
  ['absent', '-f', 'deps'],
];

function refuseRespelled(repo: string, label: string): void {
  const before = stored(repo);
  for (const [setting, ...args] of respelledRequests) {
    setIgnoreCase(repo, setting);
    assert.equal(add(repo, ...args), undefined, `${label}, ignorecase ${setting}: ${args.join(' ')}`);
  }
  assert.deepEqual(stored(repo), before, label);
}

for (const kind of ['file', 'directory', 'submodule'] as const) {
  test(`adding a directory declines when a tracked ${kind} below it only changed letter case`, (t) => {
    const repo = makeRepo(t);
    const deps = join(repo, 'deps');
    const lib = join(deps, 'lib');
    mkdirSync(deps);
    if (kind === 'file') {
      writeFileSync(lib, 'file\n');
    } else {
      mkdirSync(lib);
      writeFileSync(join(lib, 'inner.txt'), 'inner\n');
    }
    if (kind === 'submodule') {
      init(lib);
      assert.equal(add(lib, '--', 'inner.txt'), '');
      const identity = ['-c', 'user.name=test', '-c', 'user.email=test@example.invalid'];
      assert.equal(tryExecGitSyncInProcess(lib, [...identity, 'commit', '-qm', 'nested'], env), '');
    }
    assert.equal(add(repo, '--', 'valid.txt', 'deps'), '');
    assert.ok(stored(repo).index.includes('deps/lib'));

    respell(deps, 'lib', 'LIB');
    writeFileSync(join(repo, 'valid.txt'), 'changed after staging\n');
    refuseRespelled(repo, kind);
    if (kind === 'submodule') {
      rmSync(join(deps, 'LIB', '.git'), { recursive: true, force: true });
      refuseRespelled(repo, 'submodule without its checkout');
    }
  });
}
