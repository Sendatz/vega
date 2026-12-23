import assert from 'node:assert/strict';
import { chmod, lstat, readFile, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { fixture, installCallerSnapshotGitEnv, unusual } from './caller-snapshot.test.fixture.js';

const posixOnly = { skip: process.platform === 'win32' };

describe('caller snapshot', () => {
  installCallerSnapshotGitEnv();

  test('distinguishes same-length dirty edits with identical Git records and leaves the index alone', async (t) => {
    const { repo, write, status, snapshot } = await fixture(t);
    await utimes(join(repo, 'nested/file'), new Date(0), new Date(0));
    await write('tracked', 'first');
    const index = await readFile(join(repo, '.git/index'));
    const records = await status();
    const before = await snapshot();
    assert.equal(before.clean, false);
    assert.match(before.fingerprint, /^[a-f0-9]{64}$/);
    assert.deepEqual(await snapshot(), before);
    await write('tracked', 'other');
    assert.equal(await status(), records);
    assert.notEqual((await snapshot()).fingerprint, before.fingerprint);
    await write('tracked', 'first');
    assert.deepEqual(await snapshot(), before);
    assert.deepEqual(await readFile(join(repo, '.git/index')), index);
  });

  test('distinguishes a new staged blob with identical MM status and worktree contents', async (t) => {
    const { git, status, write, snapshot } = await fixture(t);
    await write('tracked', 'stage one');
    await git('add', 'tracked');
    const first = (await git('rev-parse', ':tracked')).trim();
    await write('tracked', 'stage two');
    await git('add', 'tracked');
    await write('tracked', 'unstaged');
    assert.match(await status(), /1 MM /);
    const before = await snapshot();
    await git('update-index', '--cacheinfo', '100644', first, 'tracked');
    assert.match(await status(), /1 MM /);
    assert.notEqual((await snapshot()).fingerprint, before.fingerprint);
  });

  test('clean snapshots include the branch and commit but ignore tracking metadata', async (t) => {
    const { git, snapshot } = await fixture(t);
    const main = await snapshot();
    assert.equal(main.clean, true);
    await git('switch', '-qc', 'topic');
    const topic = await snapshot();
    assert.equal(topic.clean, true);
    assert.notEqual(topic.fingerprint, main.fingerprint);
    await git('branch', '--set-upstream-to=main');
    assert.deepEqual(await snapshot(), topic);
    await git('commit', '--allow-empty', '-qm', 'new head');
    const next = await snapshot();
    assert.equal(next.clean, true);
    assert.notEqual(next.fingerprint, topic.fingerprint);
  });

  test('hashes untracked bytes and executable bits under the exact Git name', posixOnly, async (t) => {
    const { repo, git, write, snapshot } = await fixture(t);
    await git('config', 'status.showUntrackedFiles', 'no');
    await write(unusual, 'one');
    await chmod(join(repo, unusual), 0o644);
    const first = await snapshot();
    assert.equal(first.clean, false);
    await write(unusual, 'two');
    const second = await snapshot();
    assert.notEqual(second.fingerprint, first.fingerprint);
    await chmod(join(repo, unusual), 0o654);
    assert.notEqual((await snapshot()).fingerprint, second.fingerprint);
  });

  test('hashes the raw symlink text and never follows its target', posixOnly, async (t) => {
    const { repo, root, snapshot } = await fixture(t);
    const link = join(repo, 'link');
    const target = join(root, 'outside');
    await symlink(target, link);
    const dangling = await snapshot();
    assert.equal(dangling.clean, false);
    await writeFile(target, 'new contents');
    assert.deepEqual(await snapshot(), dangling);
    const mode = (await lstat(link)).mode & 0o777;
    await rm(link);
    await writeFile(link, target);
    await chmod(link, mode);
    assert.notEqual((await snapshot()).fingerprint, dangling.fingerprint);
    await rm(link);
    await symlink(Buffer.from([0xfe]), link);
    const first = await snapshot();
    await rm(link);
    await symlink(Buffer.from([0xff]), link);
    assert.notEqual((await snapshot()).fingerprint, first.fingerprint);
  });
});
