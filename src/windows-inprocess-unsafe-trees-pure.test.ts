import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { initCommittedGitRepo } from './cli-test-runner.test.fixture.js';
import { tryExecFixtureGitSync as tryExecGitSyncInProcess } from './core/git-operations.test.fixture.js';

const env = { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_ATTR_NOSYSTEM: '1' };
const commit = '-c user.name=T -c user.email=t@localhost commit';

test('trees with 8.3 short names or symlinks are not checked out in-process on Windows', (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'svega-win-trees-')));
  const { platform } = process;
  t.after(() => rmSync(root, { recursive: true, force: true }));
  t.after(() => Object.defineProperty(process, 'platform', { value: platform }));
  initCommittedGitRepo(root, { 'src/lib/a.txt': 'a\n' });
  Object.defineProperty(process, 'platform', { value: 'win32' });
  const git = (args: string) => tryExecGitSyncInProcess(root, args.split(' '), env)?.trim();
  for (const [path, mode] of [['PROGRA~1', '100644'], ['link', '120000']]) {
    for (const command of [`update-index --add --cacheinfo ${mode} ${git('rev-parse HEAD:src/lib/a.txt')} ${path}`, `${commit} -qm unsafe`, `branch unsafe-${mode}`, ...['update-ref refs/heads/main', 'read-tree'].map((name) => `${name} ${git('rev-parse HEAD')}`)]) assert.equal(git(command), '', command);
    for (const command of ['switch', 'checkout', 'merge -q --no-edit', 'merge -q --ff-only', 'merge -q --no-ff -m m', 'rebase']) assert.equal(git(`${command} unsafe-${mode}`), undefined, `${path} ${command}`);
  }
});
