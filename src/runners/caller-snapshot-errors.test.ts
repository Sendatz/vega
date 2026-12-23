import assert from 'node:assert/strict';
import { mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { callerSnapshot } from './caller-snapshot.js';
import { fixture, installCallerSnapshotGitEnv, unusual } from './caller-snapshot.test.fixture.js';

const posixOnly = { skip: process.platform === 'win32' };

describe('caller snapshot', () => {
  installCallerSnapshotGitEnv();

  test('includes missing parents, staged deletions and the destination of a rename', posixOnly, async (t) => {
    const { repo, git, write, snapshot } = await fixture(t);
    await rm(join(repo, 'nested'), { recursive: true });
    const removed = await snapshot();
    assert.equal(removed.clean, false);
    assert.deepEqual(await snapshot(), removed);
    await git('add', '-u');
    assert.notEqual((await snapshot()).fingerprint, removed.fingerprint);
    await mkdir(join(repo, 'nested'));
    await git('mv', 'tracked', unusual);
    await write(unusual, 'one');
    const renamed = await snapshot();
    await write(unusual, 'two');
    assert.notEqual((await snapshot()).fingerprint, renamed.fingerprint);
  });

  test('refuses to descend through a symlink or a file at a deleted directory', async (t) => {
    const { root, repo, write, snapshot } = await fixture(t);
    const parent = join(repo, 'nested');
    await rm(parent, { recursive: true });
    await symlink(root, parent, 'dir');
    await assert.rejects(snapshot(), /parent/);
    await rm(parent);
    await write('nested', 'replacement');
    await assert.rejects(snapshot(), /parent/);
  });

  test('refuses a directory or a socket in place of a tracked file', posixOnly, async (t) => {
    const { repo, snapshot } = await fixture(t);
    const file = join(repo, 'tracked');
    await rm(file);
    await mkdir(file);
    await assert.rejects(snapshot(), /Unsupported/);
    await rm(file, { recursive: true });
    const cwd = process.cwd();
    const server = createServer();
    try {
      process.chdir(repo);
      await new Promise<void>((ready, failed) => server.once('error', failed).listen('tracked', ready));
      await assert.rejects(snapshot(), /Unsupported/);
    } finally {
      await new Promise<void>((closed) => server.close(() => closed()));
      process.chdir(cwd);
    }
  });

  test('rejects a missing submodule and unavailable Git state', async (t) => {
    const { root, git, snapshot } = await fixture(t);
    const head = (await git('rev-parse', 'HEAD')).trim();
    await git('update-index', '--add', '--cacheinfo', '160000', head, 'module');
    await assert.rejects(snapshot(), /submodule/);
    await assert.rejects(callerSnapshot(join(root, 'missing')));
    await writeFile(join(root, '.git'), 'gitdir: unavailable\n');
    await assert.rejects(callerSnapshot(root));
  });
});
