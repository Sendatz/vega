import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import test from 'node:test';
import { files, item, reviewed, task } from './cli-task-missing-trunk.test.fixture.js';
import { makeFixture } from './work-cli.test.fixture.js';

test('a remote merge is still observed when no trunk resolves', async (t) => {
  const f = makeFixture(t, files);
  const { head } = await reviewed(f, ['--base', 'main']);
  f.git(f.repo, 'branch', '-m', 'main', 'parked');
  const bin = join(f.root, 'fake-gh');
  mkdirSync(bin);
  const pr = JSON.stringify({ number: 7, state: 'MERGED', headRefOid: head, mergedAt: '2026-01-01T00:00:00Z' });
  writeFileSync(join(bin, 'gh'), `#!/bin/sh\nprintf '%s' '${pr}'\n`);
  chmodSync(join(bin, 'gh'), 0o755);

  await task(f, ['status'], { ...f.env, PATH: `${bin}${delimiter}${f.env.PATH}` });

  assert.equal(item(f).stage, 'merged');
});
