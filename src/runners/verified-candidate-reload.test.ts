import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { cp, readFile, readdir, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { checkVerifiedCandidate, issueVerifiedCandidate, type VerifiedCandidateOptions } from './verified-candidate.js';
import { driverScript, fixture, signingKey, spawns } from './verified-candidate.test.fixture.js';

async function issued() {
  const context = await fixture();
  const result = await issueVerifiedCandidate(context.options);
  assert.equal(result.valid, true, result.reasons.join(' '));
  const receiptPath = result.receiptPath ?? '';
  return { ...context, result, receiptPath, directory: dirname(receiptPath) };
}

test('G4b reloads a stored receipt without running any driver', async () => {
  const { options, result, spawnLog } = await issued();
  assert.deepEqual(await checkVerifiedCandidate(options), result);
  assert.equal((await spawns(spawnLog)).length, 1);
});

test('G4b rejects a moved trunk, stale policy, other identities, and a missing receipt', async () => {
  const { options, driver, feature, receiptPath, spawnLog, commit } = await issued();
  const before = await readFile(receiptPath, 'utf8');
  const trunkSha = await commit('main', { 'README.md': 'trunk moved\n' });
  const cases: readonly [Partial<VerifiedCandidateOptions>, RegExp][] = [
    [{ trunkSha }, /trunkSha differs/],
    [{ policyDigest: 'f'.repeat(64) }, /policyDigest differs/],
    [{ drivers: [{ ...driver, envTemplate: { SVEGA_EXPECTED_JSON: '{"state":"other"}' } }] }, /did not produce the expected result/],
    [{ drivers: [{ ...driver, exercise: 'true' }] }, /observations differ/],
    [{ featureMap: [{ ...feature, scenario: 'another scenario' }] }, /^Stored observation must match exactly one required feature\.$/],
    [{ isTrusted: () => false }, /not trusted/],
    [{ signingKey: 'another-key' }, /signature-invalid/],
    [{ verifierId: 'someone-else' }, /assigned reviewer/],
    [{ ownerId: 'someone-else' }, /owner-mismatch/],
    [{ cacheRoot: join(options.cacheRoot, 'empty') }, /missing/],
  ];
  for (const [change, reason] of cases) {
    const result = await checkVerifiedCandidate({ ...options, ...change });
    assert.equal(result.valid, false, String(reason));
    assert.match(result.reasons.join('\n'), reason);
    assert.deepEqual(result.coveredFeatures, []);
    assert.equal(result.receiptPath, undefined);
  }
  assert.equal(await readFile(receiptPath, 'utf8'), before);
  assert.equal((await spawns(spawnLog)).length, 1);
});

test('G4b rejects a bundle moved from another head', async () => {
  const { options, directory, commit } = await issued();
  const headSha = await commit('reviewed-topic', { 'src/more.txt': 'more\n' });
  await cp(directory, join(dirname(directory), headSha), { recursive: true });
  const result = await checkVerifiedCandidate({ ...options, headSha });
  assert.equal(result.valid, false);
  assert.match(result.reasons.join('\n'), /commit-mismatch/);
});

test('G4b rejects altered, missing, malformed, or redirected stored bytes', async () => {
  const { options, parent, receiptPath, directory } = await issued();
  const original = await readFile(receiptPath, 'utf8');
  const stored = JSON.parse(original) as {
    observations: { exitCode: number; observed: string; artifacts: { path: string; ref: string }[] }[];
  };
  const observed = stored.observations[0]?.observed ?? '';
  const artifact = stored.observations[0]?.artifacts[0]?.ref ?? '';
  const rejected = async (reason: RegExp): Promise<void> => {
    const result = await checkVerifiedCandidate(options);
    assert.equal(result.valid, false, String(reason));
    assert.match(result.reasons.join('\n'), reason);
  };
  for (const ref of [observed, artifact]) {
    const path = join(directory, ref);
    const bytes = await readFile(path);
    await writeFile(path, 'altered');
    await rejected(/altered/);
    await rm(path);
    await rejected(/missing/);
    await writeFile(join(parent, 'outside'), bytes);
    await symlink(join(parent, 'outside'), path);
    await rejected(/regular file inside the cache/);
    await rm(path);
    await writeFile(path, bytes);
  }
  const edited = (change: (value: typeof stored) => void): string => {
    const value = JSON.parse(original) as typeof stored;
    change(value);
    return JSON.stringify(value);
  };
  const bundles: readonly [string, RegExp][] = [
    ['{', /malformed/],
    ['{"receipt":{}}', /malformed/],
    ['{"receipt":{},"observations":[null]}', /malformed/],
    [edited((value) => { const [first] = value.observations; if (first) first.observed = '../../outside'; }), /malformed/],
    [edited((value) => { const [first] = value.observations; if (first) first.exitCode = 2; }), /did not produce/],
    [edited((value) => { value.observations[0]?.artifacts.pop(); }), /artifact hashes differ/],
    [edited((value) => { value.observations.pop(); }), /no observation/],
  ];
  for (const [bundle, reason] of bundles) {
    await writeFile(receiptPath, bundle);
    await rejected(reason);
  }
  await writeFile(receiptPath, original);
  assert.equal((await checkVerifiedCandidate(options)).valid, true);
  await rename(directory, join(parent, 'moved'));
  await symlink(join(parent, 'moved'), directory);
  assert.ok((await readdir(directory)).includes('receipt.json'));
  await rejected(/regular file inside the cache/);
});

test('O2 reloads a legitimate replacement character and rejects bytes that only decode to one', async () => {
  const { options, driver, feature, spawnLog } = await fixture();
  const named = {
    ...options,
    featureMap: [{ ...feature, scenario: 'app \uFFFD starts' }],
    drivers: [{ ...driver, envTemplate: { SVEGA_EXPECTED_JSON: '{"extra":true,"state":"fixed","label":"\uFFFD"}' } }],
    signingKey,
  };
  const script = join(dirname(spawnLog), 'driver.mjs');
  await writeFile(script, driverScript.replace('extra: true', "extra: true, label: '\\uFFFD'"));
  const result = await issueVerifiedCandidate(named);
  assert.deepEqual(result.reasons, []);
  assert.deepEqual(await checkVerifiedCandidate(named), result);

  const receiptPath = result.receiptPath ?? '';
  const directory = dirname(receiptPath);
  const original = await readFile(receiptPath);
  const stored = JSON.parse(original.toString('utf8')) as { observations: { observed: string }[] };
  const [observation] = stored.observations;
  assert.ok(observation);
  const replacement = Buffer.from('\uFFFD');
  const corrupt = (bytes: Buffer): Buffer => {
    const at = bytes.indexOf(replacement);
    assert.ok(at >= 0);
    return Buffer.concat([bytes.subarray(0, at), Buffer.from([0xff]), bytes.subarray(at + replacement.length)]);
  };
  const bom = (bytes: Buffer): Buffer => Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), bytes]);
  const observed = await readFile(join(directory, observation.observed));
  for (const [change, reason] of [[corrupt, /not valid UTF-8/], [bom, /did not produce/]] as const) {
    const bytes = change(observed);
    const ref = `blobs/${createHash('sha256').update(bytes).digest('hex')}`;
    await writeFile(join(directory, ref), bytes);
    observation.observed = ref;
    await writeFile(receiptPath, JSON.stringify(stored));
    assert.match((await checkVerifiedCandidate(named)).reasons.join('\n'), reason);
  }
  for (const [change, reason] of [[corrupt, /not valid UTF-8/], [bom, /malformed/]] as const) {
    await writeFile(receiptPath, change(original));
    assert.match((await checkVerifiedCandidate(named)).reasons.join('\n'), reason);
  }
});
