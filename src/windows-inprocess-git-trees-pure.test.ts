import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { tryAddLinkedWorktreeInProcess } from './core/git.js';
import { withAmbientEnv } from './core/signing-env.js';
import { tryMaterializeSmallCandidate } from './runners/candidate.js';
import { commit, env, windowsFixture } from './windows-inprocess.test.fixture.js';

test('trees with 8.3 short names or symlinks are not checked out in-process on Windows', (t) => {
  const { git } = windowsFixture(t);
  for (const [path, mode] of [['PROGRA~1', '100644'], ['link', '120000']]) {
    for (const command of [`update-index --add --cacheinfo ${mode} ${git('rev-parse HEAD:src/lib/a.txt')} ${path}`, `${commit} -qm unsafe`, `branch unsafe-${mode}`, ...['update-ref refs/heads/main', 'read-tree'].map((name) => `${name} ${git('rev-parse HEAD')}`)]) assert.equal(git(command), '', command);
    for (const command of ['switch', 'checkout', 'merge -q --no-edit', 'merge -q --ff-only', 'merge -q --no-ff -m m', 'rebase']) assert.equal(git(`${command} unsafe-${mode}`), undefined, `${path} ${command}`);
  }
});

test('worktree add and candidates leave nothing behind for git to trip over on Windows', async (t) => {
  const { root, git } = windowsFixture(t);
  const rejects = async (target = 'w'.repeat(255), gitEnv: NodeJS.ProcessEnv = env) => {
    assert.equal(git(`worktree add -b wt ${target}`, gitEnv), undefined);
    assert.equal(await withAmbientEnv(gitEnv, () => tryAddLinkedWorktreeInProcess(root, join(root, target), 'wt', git('rev-parse HEAD') ?? '')), false);
    for (const path of [target, '.git/worktrees/wt', '.git/refs/heads/wt']) assert.ok(!existsSync(join(root, path)), path);
  };
  writeFileSync(join(root, '.git/global'), '[core]\n\tautocrlf = true\n');
  await rejects('wt', { ...env, GIT_CONFIG_GLOBAL: join(root, '.git/global') });
  assert.equal(git(`worktree add -b other sub/${'w'.repeat(255)}`), '');
  await rejects();
  git(`update-index --add --cacheinfo 120000 ${git('rev-parse HEAD:src/lib/a.txt')} link`);
  git(`${commit} -qm link`);
  await rejects('wt');
  mkdirSync(join(root, 'stage'));
  assert.equal(tryMaterializeSmallCandidate(join(root, 'stage'), 'sha1', git('rev-parse HEAD^{tree}') ?? '', [join(root, '.git/objects')], false), false);
  assert.deepEqual(readdirSync(join(root, 'stage')), []);
});

test('merge, mv, rebase, cherry-pick, rm and hash-object leave unsafe worktrees to git on Windows', (t) => {
  const { root, git } = windowsFixture(t);
  for (const command of [`update-index --add --cacheinfo 100644 ${git('rev-parse HEAD:src/lib/a.txt')} side`, `${commit} -qm side`, 'branch side', 'reset -q --hard HEAD~1']) assert.equal(git(command), '', command);
  const commands = ['merge -q --no-ff -m m side', 'mv src/lib/a.txt c.txt', 'rm -q src/lib/a.txt', 'merge -q --no-edit side', 'cherry-pick side', 'rebase side', 'hash-object -w src/lib/a.txt'];
  for (const [path, content] of [['.git/global', '[core]\n\tautocrlf = true\n'], ['src/.gitattributes', '*.txt ident\n'], ['src/lib/a.txt', 'edit\n']] as const) {
    writeFileSync(join(root, path), content);
    for (const command of commands) assert.equal(git(command, path === '.git/global' ? { ...env, GIT_CONFIG_GLOBAL: join(root, path) } : env), undefined, `${path} ${command}`);
    assert.deepEqual([readFileSync(join(root, path), 'utf8'), ...readdirSync(root)], [content, '.git', 'src']);
    rmSync(join(root, 'src/.gitattributes'), { force: true });
  }
  for (const command of ['checkout -- src/lib/a.txt', ...commands.slice(0, 2), 'rm -q c.txt']) assert.equal(git(command), '', command);
});
