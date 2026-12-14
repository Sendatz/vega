import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { ensureDir, resolveCacheRoot } from '../core/cache.js';
import type { VerifyDriverSpec } from '../types.js';
import { featureEnvironment } from './feature-environment.js';
import { withFeatureService } from './feature-service.js';

async function fixture(t: TestContext, commands: Partial<VerifyDriverSpec> = {}) {
  const cacheRoot = resolveCacheRoot();
  await ensureDir(cacheRoot);
  const tree = await mkdtemp(join(cacheRoot, 'feature service-'));
  t.after(() => rm(tree, { recursive: true, force: true }));
  const driver: VerifyDriverSpec = { id: 'fixture', kind: 'cli', exercise: 'exit 1', timeoutMs: 10_000, ...commands };
  const environment = featureEnvironment({
    tree, featureDir: tree, baseSha: 'base', headSha: 'head', featureId: 'fixture',
    scenario: undefined, port: 0, envTemplate: undefined, path: process.env.PATH,
  });
  await ensureDir(environment.serviceEvidenceDir);
  await ensureDir(environment.evidenceDir);
  return { operation: 'change' as const, driver, tree, environment };
}

test('runs the exercise once without a service', async (t) => {
  const input = await fixture(t);
  let calls = 0;
  const result = await withFeatureService(input, async () => ++calls);

  assert.equal(calls, 1);
  assert.deepEqual(result, { value: 1, steps: {}, reasons: [] });
});

test('a failed probe skips the exercise and preserves teardown and early exit failures', async (t) => {
  const input = await fixture(t, {
    start: 'exit 0',
    diagnose: 'echo offline >&2; exit 2',
    teardown: 'echo still busy >&2; exit 3',
  });
  let calls = 0;
  const result = await withFeatureService(input, async () => ++calls);

  assert.equal(calls, 0);
  assert.equal('value' in result, false);
  assert.equal(result.steps.start?.exitCode, 0);
  assert.equal(result.steps.diagnose?.exitCode, 2);
  assert.equal(result.steps.teardown?.exitCode, 3);
  assert.deepEqual(result.reasons, [
    'Diagnose failed: offline',
    'Teardown exited with 3: still busy',
    'Service exited before teardown; the start command must stay in the foreground.',
  ]);
});

const foreground = {
  start: 'test -z "$SVEGA_OBSERVED_JSON" && echo $$ > "$SVEGA_EVIDENCE_DIR/pid" && exec sleep 60',
  diagnose: 'test -z "$SVEGA_OBSERVED_JSON" && test -s "$SVEGA_EVIDENCE_DIR/pid" && [ -f probed ] || { touch probed; exit 1; }',
  teardown: 'test -z "$SVEGA_OBSERVED_JSON" && kill -0 "$(cat service-evidence/pid)" && echo done > "$SVEGA_EVIDENCE_DIR/cleanup"',
};

async function assertStopped(serviceDir: string): Promise<void> {
  const pid = Number(await readFile(join(serviceDir, 'pid'), 'utf8'));
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
}

test('keeps the last successful probe and stops the foreground service after teardown', async (t) => {
  const input = await fixture(t, foreground);
  const result = await withFeatureService(input, async () => readFile(join(input.tree, 'probed'), 'utf8'));

  assert.deepEqual(result.reasons, []);
  assert.equal(result.value, '');
  assert.equal(result.steps.diagnose?.exitCode, 0);
  assert.equal(result.steps.teardown?.exitCode, 0);
  assert.equal(result.steps.start?.command, foreground.start);
  assert.equal(result.steps.start?.timedOut, false);
  assert.equal(await readFile(join(input.environment.evidenceDir, 'cleanup'), 'utf8'), 'done\n');
  await assertStopped(input.environment.serviceEvidenceDir);
});

test('an exercise exception still runs teardown and waits for service shutdown', async (t) => {
  const input = await fixture(t, foreground);
  const result = await withFeatureService(input, async () => { throw new Error('exercise failed'); });

  assert.deepEqual(result.reasons, ['Driver run failed: exercise failed']);
  assert.equal('value' in result, false);
  assert.equal(result.steps.teardown?.exitCode, 0);
  assert.equal(result.steps.start?.command, foreground.start);
  await assertStopped(input.environment.serviceEvidenceDir);
});

test('keeps the exercise result when teardown exceeds the bounded timeout', async (t) => {
  const input = await fixture(t, { teardown: 'exec sleep 60', timeoutMs: 100.5 });
  const value = { observed: false };
  const result = await withFeatureService(input, async () => value);

  assert.equal(result.value, value);
  assert.equal(result.steps.teardown?.timedOut, true);
  assert.deepEqual(result.reasons, ['Teardown exceeded 100ms.']);
});

test('setup errors skip the exercise and still run teardown', async (t) => {
  const input = await fixture(t, { start: 'exit 1', teardown: 'exit 0' });
  const environment = {
    ...input.environment,
    get serviceEnv(): NodeJS.ProcessEnv { throw new Error('missing service environment'); },
  };
  let calls = 0;
  const result = await withFeatureService({ ...input, environment }, async () => ++calls);

  assert.equal(calls, 0);
  assert.deepEqual(result.reasons, ['Driver run failed: missing service environment']);
  assert.equal(result.steps.teardown?.exitCode, 0);
});

test('a teardown exception preserves the value and still stops the service', async (t) => {
  const input = await fixture(t, foreground);
  const environment = {
    ...input.environment,
    get env(): NodeJS.ProcessEnv { throw new Error('missing teardown environment'); },
  };
  const result = await withFeatureService({ ...input, environment }, async () => false);

  assert.equal(result.value, false);
  assert.deepEqual(result.reasons, ['Teardown failed: missing teardown environment']);
  assert.equal(result.steps.start?.command, foreground.start);
  await assertStopped(environment.serviceEvidenceDir);
});

for (const operation of ['baseline', 'change'] as const) {
  test(`classifies a service exiting with 143 during successful teardown for ${operation}`, async (t) => {
    const input = await fixture(t, {
      start: 'echo $$ > pid; while [ ! -f stop ]; do sleep 0.02; done; exit 143',
      diagnose: 'test -s pid',
      teardown: 'touch stop; while kill -0 "$(cat pid)" 2>/dev/null; do sleep 0.02; done',
    });
    const result = await withFeatureService({ ...input, operation }, async () => 'done');

    assert.equal(result.value, 'done');
    assert.equal(result.steps.start?.exitCode, 143);
    assert.equal(result.steps.teardown?.exitCode, 0);
    assert.deepEqual(result.reasons, operation === 'change' ? [] : ['Service exited with 143.']);
  });
}
