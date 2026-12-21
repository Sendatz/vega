import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { localCommit } from './candidate.js';
import {
  fixtureEnvironment,
  pureFixture,
  replaceGitVariables,
  state,
  writeAnnotatedTagObject,
} from './local-commit-pure.test.fixture.js';

describe('local commit', () => {
  const inheritedEnvironment = { ...process.env };
  before(() => replaceGitVariables(fixtureEnvironment()));
  after(() => replaceGitVariables(inheritedEnvironment));

  for (const [objectFormat, length] of [['sha1', 40], ['sha256', 64]] as const) {
    test(`resolves a literal full ${objectFormat} commit ID and its first parent`, async (t) => {
      const { remote, initial, merge } = await pureFixture(t, objectFormat);
      const landed = await merge();
      const before = await state(remote);
      assert.equal(landed.length, length);
      assert.equal(await localCommit(remote, landed), landed);
      assert.equal(await localCommit(remote, landed, '^1'), initial);
      assert.equal(await state(remote), before);
    });

    test(`refuses abbreviations, revision expressions and names in a ${objectFormat} repository`, async (t) => {
      const { remote, merge } = await pureFixture(t, objectFormat);
      const landed = await merge();
      const hexName = 'a'.repeat(length === 40 ? 64 : 40);
      mkdirSync(join(remote, '.git', 'refs', 'tags'), { recursive: true });
      writeFileSync(join(remote, '.git', 'refs', 'tags', 'v1'), `${landed}\n`);
      writeFileSync(join(remote, '.git', 'refs', 'heads', hexName), `${landed}\n`);
      const revisions = [
        landed.slice(0, 7), landed.slice(0, length - 1), landed.slice(0, length / 2),
        landed.toUpperCase(), `${landed}^1`, `${landed}~0`, `${landed}^{commit}`, ` ${landed}`, `${landed}\n`,
        'HEAD', 'main', 'refs/heads/main', 'v1', hexName, '',
      ];
      for (const revision of revisions) {
        assert.equal(await localCommit(remote, revision), undefined, JSON.stringify(revision));
        assert.equal(await localCommit(remote, revision, '^1'), undefined, JSON.stringify(revision));
      }
    });

    test(`refuses ${objectFormat} object IDs that do not name a commit`, async (t) => {
      const { remote, landedTree, landedBlob, merge } = await pureFixture(t, objectFormat);
      const landed = await merge();
      const tagOid = writeAnnotatedTagObject(join(remote, '.git'), objectFormat, 'v1', landed, 'annotated');
      for (const [label, object] of [['v1', tagOid], [`${landed}^{tree}`, landedTree], [`${landed}:value`, landedBlob]] as const) {
        assert.equal(await localCommit(remote, object), undefined, label);
        assert.equal(await localCommit(remote, object, '^1'), undefined, label);
      }
    });
  }
});
