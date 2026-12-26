import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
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
const inner = 'deps/lib/inner.txt';
const directoryRequests = [
  ['--', 'deps'],
  ['--', 'deps/lib'],
  ['deps/lib/'],
  ['-f', 'deps/lib'],
  ['-f', '.'],
  ['valid.txt', 'deps/lib'],
];

function add(repo: string, ...args: string[]): string | undefined {
  return tryExecGitSyncInProcess(repo, ['add', ...args], env);
}

function commitNested(lib: string): void {
  const identity = ['-c', 'user.name=test', '-c', 'user.email=test@example.invalid'];
  assert.equal(tryExecGitSyncInProcess(lib, [...identity, 'commit', '-qm', 'nested', '--allow-empty'], env), '');
}

function initNested(lib: string): void {
  assert.notEqual(tryExecGitSyncInProcess(lib, ['init', '-q', '-b', 'main'], env), undefined);
  assert.equal(add(lib, '--', 'inner.txt'), '');
  commitNested(lib);
}

function makeRepo(t: TestContext): { readonly repo: string; readonly lib: string } {
  const repo = realpathSync(mkdtempSync(join(tmpdir(), 'svega-add-gitlinks-')));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  assert.notEqual(tryExecGitSyncInProcess(repo, ['init', '-q', '-b', 'main'], env), undefined);
  const lib = join(repo, 'deps', 'lib');
  mkdirSync(lib, { recursive: true });
  for (const path of ['valid.txt', 'deps/plain.txt', inner]) writeFileSync(join(repo, path), `${path}\n`);
  return { repo, lib };
}

function stored(repo: string) {
  return {
    index: readFileSync(join(repo, '.git', 'index')),
    objects: readdirSync(join(repo, '.git', 'objects'), { recursive: true }).map(String).sort(),
  };
}

function modeOf(repo: string, path: string): number | undefined {
  const raw = readFileSync(join(repo, '.git', 'index'));
  const at = raw.indexOf(`${path}\0`);
  return at === -1 ? undefined : raw.readUInt32BE(at - 38);
}

function refuseAll(repo: string, label: string, requests: readonly (readonly string[])[]): void {
  const before = stored(repo);
  for (const args of requests) {
    assert.equal(add(repo, ...args), undefined, `${label}: ${args.join(' ')}`);
    assert.deepEqual(stored(repo), before, `${label}: ${args.join(' ')}`);
  }
}

test('a recorded submodule without its checkout declines before writing the index or objects', (t) => {
  const { repo, lib } = makeRepo(t);
  initNested(lib);
  assert.equal(add(repo, '--', 'valid.txt', 'deps'), '');
  assert.equal(modeOf(repo, 'deps/lib'), 0o160000);
  const first = stored(repo).index;
  commitNested(lib);
  assert.equal(add(repo, '-f', 'deps/lib'), '');
  assert.equal(modeOf(repo, 'deps/lib'), 0o160000);
  assert.notDeepEqual(stored(repo).index, first);

  rmSync(join(lib, '.git'), { recursive: true, force: true });
  writeFileSync(join(repo, 'valid.txt'), 'changed beside the submodule\n');
  refuseAll(repo, 'populated', [
    ...directoryRequests,
    ['--', inner],
    ['-f', inner],
    ['valid.txt', inner],
  ]);
  rmSync(join(lib, 'inner.txt'));
  refuseAll(repo, 'empty', directoryRequests);
  rmSync(lib, { recursive: true });
  writeFileSync(lib, 'file in place of the submodule\n');
  refuseAll(repo, 'file', [['--', 'deps'], ['--', 'deps/lib'], ['-f', '.']]);

  assert.equal(add(repo, '--', 'valid.txt', 'deps/plain.txt'), '');
  assert.equal(modeOf(repo, 'deps/lib'), 0o160000);
  rmSync(lib);
  assert.equal(add(repo, '--', 'deps'), '');
  assert.equal(modeOf(repo, 'deps/lib'), undefined);
  assert.equal(modeOf(repo, 'deps/plain.txt'), 0o100644);
});

test('tracked children of a later nested repository decline before writing the index or objects', (t) => {
  const { repo, lib } = makeRepo(t);
  assert.equal(add(repo, '--', 'deps'), '');
  assert.equal(modeOf(repo, inner), 0o100644);
  initNested(lib);

  refuseAll(repo, 'kept', directoryRequests);
  writeFileSync(join(lib, 'inner.txt'), 'changed child\n');
  refuseAll(repo, 'changed', directoryRequests);
  writeFileSync(join(lib, 'new.txt'), 'new child\n');
  refuseAll(repo, 'new', directoryRequests);
  rmSync(join(lib, 'inner.txt'));
  refuseAll(repo, 'deleted', directoryRequests);

  assert.equal(add(repo, '--', 'valid.txt', 'deps/plain.txt'), '');
  assert.equal(modeOf(repo, 'valid.txt'), 0o100644);
  assert.equal(modeOf(repo, inner), 0o100644);
  assert.equal(modeOf(repo, 'deps/lib'), undefined);
});
