import assert from 'node:assert/strict';

import { execFileSync } from 'node:child_process';

import { writeFile } from 'node:fs/promises';

import { join } from 'node:path';

import test from 'node:test';

import { featureRecord } from './driver-record.js';

import { fixture, planned, posixOnly, rawBytes, withArtifact } from './driver-record.test.fixture.js';

test('a pipe is refused without being opened', posixOnly, async (t) => {
  const { workdir, evidence } = await fixture(t);
  const pipe = join(workdir, 'evidence/pipe');
  execFileSync('mkfifo', [pipe]);
  const release = setTimeout(() => void writeFile(pipe, rawBytes), 5_000);
  t.after(() => clearTimeout(release));
  await assert.rejects(featureRecord(withArtifact(evidence, 'pipe'), planned), /not a regular file/);
});
