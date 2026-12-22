import assert from 'node:assert/strict';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { tryExecGitSyncInProcess } from '../core/git.js';
import { localCommit } from './candidate.js';
import {
  fixtureEnvironment,
  pureFixture,
  replaceGitVariables,
  state,
} from './local-commit-pure.test.fixture.js';

describe('local commit', () => {
  const inheritedEnvironment = { ...process.env };
  before(() => replaceGitVariables(fixtureEnvironment()));
  after(() => replaceGitVariables(inheritedEnvironment));

  for (const objectFormat of ['sha1', 'sha256'] as const) {
    test(`returns the literal first parent of a ${objectFormat} merge that a legacy graft rearranges`, async (t) => {
      const { remote, initial, feature, merge } = await pureFixture(t, objectFormat);
      const landed = await merge();
      assert.equal(tryExecGitSyncInProcess(remote, ['rev-parse', 'feature'], fixtureEnvironment())?.trim(), feature);
      await mkdir(join(remote, '.git', 'info'), { recursive: true });
      await writeFile(join(remote, '.git', 'info', 'grafts'), `${landed} ${feature} ${initial}\n`);
      assert.equal(tryExecGitSyncInProcess(remote, ['rev-parse', `${landed}^1`], fixtureEnvironment())?.trim(), feature);
      const before = await state(remote);
      assert.equal(await localCommit(remote, landed), landed);
      assert.equal(await localCommit(remote, landed, '^1'), initial);
      assert.equal(await state(remote), before);
    });
  }

  for (const objectFormat of ['sha1', 'sha256'] as const) {
    test(`keeps a ${objectFormat} shallow boundary whose parent objects are present`, async (t) => {
      const { remote, initial, merge } = await pureFixture(t, objectFormat);
      const landed = await merge();
      await writeFile(join(remote, '.git', 'shallow'), `${landed}\n`);
      await mkdir(join(remote, '.git', 'info'), { recursive: true });
      await writeFile(join(remote, '.git', 'info', 'grafts'), `${landed} ${initial}\n`);
      assert.equal(await localCommit(remote, landed), landed);
      assert.equal(await localCommit(remote, landed, '^1'), undefined);
    });
  }

  test('refuses an abbreviated SHA-256 ID that has the length of a SHA-1 ID', async (t) => {
    const { remote, merge } = await pureFixture(t, 'sha256');
    const landed = await merge();
    assert.equal(await localCommit(remote, landed.slice(0, 40)), undefined);
    assert.equal(await localCommit(remote, landed.slice(0, 40), '^1'), undefined);
  });

  test('ignores replacement refs', async (t) => {
    const { remote, initial, merge } = await pureFixture(t);
    const landed = await merge();
    await mkdir(join(remote, '.git', 'refs', 'replace'), { recursive: true });
    await writeFile(join(remote, '.git', 'refs', 'replace', landed), `${initial}\n`);
    assert.equal(await localCommit(remote, landed, '^1'), initial);
  });

  test('returns undefined for the parent of a root commit', async (t) => {
    const { remote, initial } = await pureFixture(t);
    assert.equal(await localCommit(remote, initial), initial);
    assert.equal(await localCommit(remote, initial, '^1'), undefined);
  });

  test('returns undefined when the first parent object is missing', async (t) => {
    const { remote, initial, merge } = await pureFixture(t);
    const landed = await merge();
    await rm(join(remote, '.git', 'objects', initial.slice(0, 2), initial.slice(2)), { force: true });
    assert.equal(await localCommit(remote, landed), landed);
    assert.equal(await localCommit(remote, landed, '^1'), undefined);
  });

  test('returns undefined for the parent that a shallow checkout lacks', async (t) => {
    const { shallowClone, merge } = await pureFixture(t);
    const landed = await merge();
    const shallow = shallowClone();
    const before = await state(shallow);
    assert.equal(await localCommit(shallow, landed), landed);
    assert.equal(await localCommit(shallow, landed, '^1'), undefined);
    assert.equal(await state(shallow), before);
  });
});
