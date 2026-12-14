import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { ensureDir, resolveCacheRoot } from '../core/cache.js';
import { prepareFeatureWorkspace } from './feature-workspace.js';

const input = {
  tree: 'fixture-tree',
  baseSha: 'fixture-base',
  headSha: 'fixture-head',
  featureId: 'fixture-feature',
  scenario: 'fixture scenario',
  envTemplate: undefined,
  path: 'fixture-bin',
} as const;

async function privateRunDir(t: TestContext): Promise<string> {
  const cacheRoot = resolveCacheRoot();
  await ensureDir(cacheRoot);
  const root = await mkdtemp(join(cacheRoot, 'feature workspace test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const runDir = join(root, 'run dir');
  await mkdir(runDir, { mode: 0o700 });
  await writeFile(join(runDir, 'caller.txt'), 'caller data');
  return runDir;
}

async function listenOnce(port: number): Promise<void> {
  const server = createServer();
  await new Promise<void>((ready, failed) => {
    server.once('error', failed);
    server.listen(port, '127.0.0.1', ready);
  });
  await new Promise<void>((closed) => server.close(() => closed()));
}

test('prepareFeatureWorkspace creates empty private directories and routes each output to them', async (t) => {
  const runDir = await privateRunDir(t);

  const result = await prepareFeatureWorkspace({ ...input, runDir });

  const dirs = [result.workdir, result.tmpDir, result.evidenceDir, result.serviceEvidenceDir];
  assert.equal(dirname(result.featureDir), runDir);
  assert.equal(new Set(dirs).size, 4);
  assert.deepEqual((await readdir(result.featureDir)).sort(), ['evidence', 'service-evidence', 'tmp', 'work']);
  for (const dir of [result.featureDir, ...dirs]) assert.equal((await stat(dir)).mode & 0o777, 0o700);
  for (const dir of dirs) {
    assert.equal(dirname(dir), result.featureDir);
    assert.deepEqual(await readdir(dir), []);
  }
  assert.equal(result.env.SVEGA_PORT, String(result.port));
  assert.equal(result.env.SVEGA_WORKDIR, result.workdir);
  assert.equal(result.env.PATH, 'fixture-bin');
  assert.equal(result.serviceEnv.SVEGA_EVIDENCE_DIR, result.serviceEvidenceDir);
  assert.equal(result.exerciseEnv.SVEGA_EVIDENCE_DIR, result.evidenceDir);
  assert.equal(result.exerciseEnv.SVEGA_OBSERVED_JSON, result.observedPath);
  assert.equal(dirname(result.observedPath), result.evidenceDir);
  await listenOnce(result.port);
  assert.equal(await readFile(join(runDir, 'caller.txt'), 'utf8'), 'caller data');
});

test('prepareFeatureWorkspace gives parallel runs of one ID separate directories', async (t) => {
  const runDir = await privateRunDir(t);

  const results = await Promise.all(Array.from({ length: 8 }, () => prepareFeatureWorkspace({ ...input, runDir })));

  assert.equal(new Set(results.map((result) => result.featureDir)).size, 8);
  assert.equal((await readdir(runDir)).length, 9);
});

test('prepareFeatureWorkspace keeps any feature ID inside runDir and passes it through unchanged', async (t) => {
  const runDir = await privateRunDir(t);

  for (const featureId of ['', '.', '..', '../..', '/absolute/path', 'a\\b', 'nested/feature', 'x'.repeat(1000), '機能'.repeat(200)]) {
    const result = await prepareFeatureWorkspace({ ...input, featureId, runDir });

    assert.equal(dirname(result.featureDir), runDir, featureId);
    assert.equal(result.env.SVEGA_FEATURE_ID, featureId);
  }
});

test('prepareFeatureWorkspace removes only its own directory when setup fails', async (t) => {
  const runDir = await privateRunDir(t);
  const earlier = await prepareFeatureWorkspace({ ...input, runDir });
  const before = (await readdir(runDir)).sort();
  const envTemplate = {
    get FIXTURE_BROKEN(): string {
      throw new Error('fixture setup failure');
    },
  };

  await assert.rejects(prepareFeatureWorkspace({ ...input, envTemplate, runDir }), /fixture setup failure/);

  assert.deepEqual((await readdir(runDir)).sort(), before);
  assert.deepEqual(await readdir(earlier.workdir), []);
  assert.equal(await readFile(join(runDir, 'caller.txt'), 'utf8'), 'caller data');
});
