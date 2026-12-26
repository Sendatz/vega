import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { tryExecGitSyncInProcess } from './git.js';

const env: NodeJS.ProcessEnv = {
  PATH: process.env.PATH,
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_ATTR_NOSYSTEM: '1',
};
const rootChild = 'skip/root.txt';
const deepChild = 'a/skip/deep.txt';
const neighbor = 'a/keep.txt';

interface Repo {
  readonly path: string;
  readonly index: string;
}

function add(repo: Repo, ...args: string[]): string | undefined {
  return tryExecGitSyncInProcess(repo.path, ['add', ...args], env);
}

function makeRepo(t: TestContext, rule: string): Repo {
  const path = realpathSync(mkdtempSync(join(tmpdir(), 'svega-add-root-ignore-')));
  t.after(() => rmSync(path, { recursive: true, force: true }));
  assert.notEqual(tryExecGitSyncInProcess(path, ['init', '-q', '-b', 'main'], env), undefined);
  mkdirSync(join(path, 'skip'));
  mkdirSync(join(path, 'a', 'skip'), { recursive: true });
  writeFileSync(join(path, '.gitignore'), `${rule}\n`);
  for (const file of ['valid.txt', rootChild, deepChild, neighbor]) writeFileSync(join(path, file), `${file}\n`);
  return { path, index: join(path, '.git', 'index') };
}

function stored(repo: Repo) {
  return {
    index: existsSync(repo.index) ? readFileSync(repo.index) : undefined,
    objects: readdirSync(join(repo.path, '.git', 'objects'), { recursive: true }).map(String).sort(),
  };
}

function refuse(repo: Repo, label: string, ...paths: string[]): void {
  const before = stored(repo);
  assert.equal(add(repo, '--', ...paths), undefined, label);
  assert.deepEqual(stored(repo), before, label);
}

function setIgnoreCase(repo: Repo, value: boolean): void {
  const path = join(repo.path, '.git', 'config');
  const config = readFileSync(path, 'utf8').replace(/^\s*ignorecase = .*\n/m, '');
  writeFileSync(path, config.replace('[core]\n', `[core]\n\tignorecase = ${value}\n`));
}

test('significant whitespace in a root rule declines while trailing spaces and CRLF stay in process', (t) => {
  const repo = makeRepo(t, 'skip/');
  for (const rule of [' skip/', '\tskip/', 'skip/\t']) {
    writeFileSync(join(repo.path, '.gitignore'), `${rule}\n`);
    for (const path of ['a', '.']) refuse(repo, `${JSON.stringify(rule)}: ${path}`, path);
  }
  for (const rule of ['skip/  ', 'skip/\r', 'skip/ \r']) {
    writeFileSync(join(repo.path, '.gitignore'), `${rule}\n`);
    assert.equal(add(repo, '--', 'a'), '', JSON.stringify(rule));
    const staged = readFileSync(repo.index);
    assert.ok(staged.includes(neighbor), JSON.stringify(rule));
    assert.ok(!staged.includes(deepChild), JSON.stringify(rule));
  }
});

test('a root rule differing only by case declines unless core.ignorecase is false', (t) => {
  const folding = makeRepo(t, 'SKIP/');
  setIgnoreCase(folding, true);
  for (const path of [deepChild, 'a/skip', 'a', '.']) refuse(folding, path, path);

  const exact = makeRepo(t, 'SKIP/');
  setIgnoreCase(exact, false);
  assert.equal(add(exact, '--', 'a'), '');
  assert.ok(readFileSync(exact.index).includes(deepChild));

  const renamed = makeRepo(t, 'VALID.txt');
  setIgnoreCase(renamed, true);
  assert.equal(add(renamed, '-f', '--', 'valid.txt'), '');
  renameSync(join(renamed.path, 'valid.txt'), join(renamed.path, 'VALID.txt'));
  refuse(renamed, 'tracked case variant', '.');
});

test('explicit add below a root-ignored directory declines before writing the index or objects', (t) => {
  const repo = makeRepo(t, 'skip');
  const cases: ReadonlyArray<readonly [string, ...string[]]> = [
    ['skip', rootChild],
    ['skip', deepChild],
    ['skip', 'valid.txt', rootChild],
    ['/skip', rootChild],
    ['a/skip', deepChild],
    ['skip/', rootChild],
    ['skip/', deepChild],
    ['skip/', 'skip'],
    ['skip/', 'a/skip'],
    ['/skip/', 'skip'],
  ];
  for (const [rule, ...paths] of cases) {
    writeFileSync(join(repo.path, '.gitignore'), `${rule}\n`);
    refuse(repo, `${rule}: ${paths.join(' ')}`, ...paths);
  }
});

test('tracked entries below a root-ignored directory decline before writing the index or objects', (t) => {
  const repo = makeRepo(t, 'skip');
  assert.equal(add(repo, '-f', '--', rootChild), '');
  writeFileSync(join(repo.path, rootChild), 'tracked update\n');
  for (const rule of ['skip', '/skip', 'skip/']) {
    writeFileSync(join(repo.path, '.gitignore'), `${rule}\n`);
    for (const path of [rootChild, 'skip', '.']) refuse(repo, `${rule}: ${path}`, path);
  }
  rmSync(join(repo.path, rootChild));
  refuse(repo, 'tracked deletion', rootChild);

  assert.equal(add(repo, '--', 'valid.txt'), '');
  const staged = readFileSync(repo.index);
  for (const path of ['valid.txt', rootChild]) assert.ok(staged.includes(path), path);
});

test('recursive add skips ignored directories at depth and keeps anchored neighbors', (t) => {
  for (const [rule, keepsDeep] of [['skip/', false], ['/skip', true]] as const) {
    const repo = makeRepo(t, rule);
    mkdirSync(join(repo.path, 'skip', '.git'));
    assert.equal(add(repo, '--', '.'), '', rule);
    const staged = readFileSync(repo.index);
    for (const path of ['.gitignore', 'valid.txt', neighbor]) assert.ok(staged.includes(path), `${rule}: ${path}`);
    assert.ok(!staged.includes(rootChild), rule);
    assert.equal(staged.includes(deepChild), keepsDeep, rule);
  }
});

test('a root rule naming a tracked file keeps its update and deletion in process', (t) => {
  const repo = makeRepo(t, 'valid.txt');
  assert.equal(add(repo, '-f', '--', 'valid.txt'), '');
  const forced = readFileSync(repo.index);
  writeFileSync(join(repo.path, 'valid.txt'), 'tracked update\n');
  assert.equal(add(repo, '--', 'valid.txt'), '');
  const updated = readFileSync(repo.index);
  assert.ok(updated.includes('valid.txt'));
  assert.notDeepEqual(updated, forced);

  rmSync(join(repo.path, 'valid.txt'));
  assert.equal(add(repo, '--', 'valid.txt', deepChild), '');
  const deleted = readFileSync(repo.index);
  assert.ok(!deleted.includes('valid.txt'));
  assert.ok(deleted.includes(deepChild));
});
