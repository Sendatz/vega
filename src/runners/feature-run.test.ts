import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { delimiter, dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { ensureDir, resolveCacheRoot } from '../core/cache.js';
import { execGit } from '../core/git.js';
import type { FeatureMapEntry, VerifyDriverSpec } from '../types.js';
import { runFeature } from './feature-run.js';

for (const name of Object.keys(process.env)) if (name.startsWith('GIT_')) delete process.env[name];
process.env.GIT_CONFIG_GLOBAL = '/dev/null';
process.env.GIT_CONFIG_NOSYSTEM = '1';
process.env.GIT_ATTR_NOSYSTEM = '1';
process.env.PATH = [dirname(process.execPath), process.env.PATH].join(delimiter);

const entry: FeatureMapEntry = {
  id: 'setting', driverId: 'reader', coveredFiles: ['value'], required: true, scenario: 'read setting',
};
const exitReason = 'Exercise exited with 1: unset';

async function commit(repo: string, value: string): Promise<string> {
  await writeFile(join(repo, 'value'), value);
  await execGit(repo, ['add', 'value', 'exercise.cjs']);
  await execGit(repo, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', value]);
  return (await execGit(repo, ['rev-parse', 'HEAD'])).trim();
}

async function fixture(t: TestContext, commands: Partial<VerifyDriverSpec> = {}) {
  const cacheRoot = resolveCacheRoot();
  await ensureDir(cacheRoot);
  const root = await realpath(await mkdtemp(join(cacheRoot, 'feature run-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const repoRoot = join(root, 'caller');
  const calls = join(root, 'calls');
  await mkdir(repoRoot);
  await execGit(repoRoot, ['init', '--template=', '-b', 'main']);
  await writeFile(join(repoRoot, 'exercise.cjs'), `
    const fs = require('node:fs');
    const env = process.env;
    const value = fs.readFileSync('value', 'utf8');
    fs.appendFileSync(env.CALLS, JSON.stringify([
      value, env.SVEGA_BASE_SHA, env.SVEGA_HEAD_SHA, env.SVEGA_FEATURE_ID,
      env.SVEGA_SCENARIO, env.SVEGA_WORKDIR, env.SVEGA_PORT, env.PATH,
    ]) + '\\n');
    fs.writeFileSync(env.SVEGA_OBSERVED_JSON, value);
    if (value === 'null' && process.argv[2] !== 'accept') {
      process.stderr.write('unset');
      process.exitCode = 1;
    }
  `);
  const baseSha = await commit(repoRoot, 'null');
  const headSha = await commit(repoRoot, 'false');
  const driver: VerifyDriverSpec = {
    id: entry.driverId, kind: 'cli', exercise: 'node exercise.cjs',
    envTemplate: { CALLS: calls }, evidenceGlob: ['observed.json'], ...commands,
  };
  return {
    repoRoot, runDir: join(root, 'runs'), calls, baseSha, headSha, entry, driver,
    operation: 'baseline' as const, oracle: { expected: false, before: { value: null } },
  };
}

for (const operation of ['baseline', 'change'] as const) {
  test(`${operation} exercises the selected commit once and retains the feature evidence`, async (t) => {
    const input = await fixture(t);
    const baseline = operation === 'baseline';
    const oracle = baseline ? input.oracle : { expected: false };
    const result = await runFeature({ ...input, operation, oracle });
    const value = baseline ? 'null' : 'false';

    assert.equal(result.status, baseline ? 'fail' : 'pass');
    assert.deepEqual(result.reasons, baseline ? [exitReason] : []);
    assert.equal(result.expected, false);
    assert.equal(result.observed, baseline ? null : false);
    assert.equal(result.steps.exercise?.exitCode, baseline ? 1 : 0);
    if (baseline) assert.equal(result.reproduced, true);
    else assert.equal('reproduced' in result, false);
    assert.ok(result.workdir && result.port);
    assert.equal(dirname(result.workdir), input.runDir);
    assert.equal(await readFile(input.calls, 'utf8'), JSON.stringify([
      value, input.baseSha, input.headSha, entry.id, entry.scenario, join(result.workdir, 'work'), String(result.port), process.env.PATH,
    ]) + '\n');
    assert.equal(await readFile(join(result.workdir, 'evidence', 'observed.json'), 'utf8'), value);
    assert.deepEqual(result.artifacts, [{ path: 'observed.json', sha256: createHash('sha256').update(value).digest('hex') }]);
  });
}

test('a passing baseline keeps null and omits reproduction', async (t) => {
  const input = await fixture(t, { exercise: 'node exercise.cjs accept' });
  const result = await runFeature({ ...input, oracle: { expected: null, before: { value: false } } });
  assert.equal(result.status, 'pass');
  assert.equal(result.expected, null);
  assert.equal(result.observed, null);
  assert.equal('reproduced' in result, false);
});

const modifyCheckout = "node -e \"require('node:fs').writeFileSync('value', 'edited')\"";
const modified = 'Driver modified the target worktree checkout under test.';

test('checkout modification alone fails an otherwise passing change', async (t) => {
  const input = await fixture(t, { teardown: modifyCheckout });
  const result = await runFeature({ ...input, operation: 'change', oracle: { expected: false } });
  assert.equal(result.status, 'fail');
  assert.equal(result.steps.exercise?.exitCode, 0);
  assert.equal(result.observed, false);
  assert.deepEqual(result.reasons, [modified]);
  assert.equal('reproduced' in result, false);
});

const extraFailures: readonly [string, Partial<VerifyDriverSpec>, string][] = [
  ['missing evidence', { evidenceGlob: ['required.log'] }, 'Required artifact is absent: required.log'],
  ['teardown failure', { teardown: "node -e \"process.stderr.write('busy'); process.exitCode = 3\"" }, 'Teardown exited with 3: busy'],
  ['checkout change', { teardown: modifyCheckout }, modified],
];

for (const [problem, commands, reason] of extraFailures) {
  test(`a matched before observation with ${problem} does not count as reproduction`, async (t) => {
    const input = await fixture(t, commands);
    const result = await runFeature(input);
    assert.equal(result.status, 'fail');
    assert.equal(result.observed, null);
    assert.deepEqual(result.reasons, [exitReason, reason]);
    assert.equal('reproduced' in result, false);
    assert.equal(await readFile(join(input.repoRoot, 'value'), 'utf8'), 'false');
  });
}

test('a dirty baseline blocks before launch', async (t) => {
  const input = await fixture(t);
  await writeFile(join(input.repoRoot, 'value'), 'draft');
  const result = await runFeature(input);
  assert.equal(result.status, 'blocked');
  assert.match(result.reasons[0] ?? '', /clean target worktree/);
  assert.deepEqual(result.steps, {});
  assert.deepEqual(result.artifacts, []);
  assert.equal('expected' in result, false);
  assert.equal('reproduced' in result, false);
  await assert.rejects(readFile(input.calls), { code: 'ENOENT' });
});

test('checkout failure returns the expected value and no execution evidence', async (t) => {
  const input = await fixture(t);
  const result = await runFeature({ ...input, baseSha: '0'.repeat(input.baseSha.length) });
  assert.equal(result.status, 'fail');
  assert.match(result.reasons[0] ?? '', /Could not create the tested tree/);
  assert.equal(result.expected, false);
  assert.deepEqual(result.steps, {});
  assert.deepEqual(result.artifacts, []);
  assert.equal('observed' in result, false);
  assert.equal('reproduced' in result, false);
  await assert.rejects(readFile(input.calls), { code: 'ENOENT' });
});
