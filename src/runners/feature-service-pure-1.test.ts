import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { ensureDir, resolveCacheRoot } from '../core/cache.js';
import type { VerifyDriverSpec } from '../types.js';
import { featureEnvironment } from './feature-environment.js';
import { withFeatureService } from './feature-service.js';

test('runs the exercise once without a service', async (t) => {
  const cacheRoot = resolveCacheRoot();
  await ensureDir(cacheRoot);
  const tree = await mkdtemp(join(cacheRoot, 'feature service-'));
  t.after(() => rm(tree, { recursive: true, force: true }));
  const driver: VerifyDriverSpec = { id: 'fixture', kind: 'cli', exercise: 'exit 1', timeoutMs: 10_000 };
  const environment = featureEnvironment({
    tree, featureDir: tree, baseSha: 'base', headSha: 'head', featureId: 'fixture',
    scenario: undefined, port: 0, envTemplate: undefined, path: process.env.PATH,
  });
  await ensureDir(environment.serviceEvidenceDir);
  await ensureDir(environment.evidenceDir);
  let calls = 0;
  const result = await withFeatureService({ operation: 'change', driver, tree, environment }, async () => ++calls);

  assert.equal(calls, 1);
  assert.deepEqual(result, { value: 1, steps: {}, reasons: [] });
});
