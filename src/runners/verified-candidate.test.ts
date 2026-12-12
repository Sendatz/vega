import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { cp, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import type { PackOrigin } from '../types.js';
import { checkVerifiedCandidate, issueVerifiedCandidate, type VerifiedCandidateOptions } from './verified-candidate.js';

type Feature = VerifiedCandidateOptions['featureMap'][number];
type Driver = VerifiedCandidateOptions['drivers'][number];

const trusted: PackOrigin = { packId: 'trusted', scope: 'repo' };
const untrusted: PackOrigin = { packId: 'untrusted', scope: 'repo' };
const signingKey = 'signing-key-marker';

const driverScript = `
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const [log] = process.argv.slice(2);
const state = readFileSync(join(process.env.SVEGA_REPO_ROOT, 'src', 'app.txt'), 'utf8').trim();
appendFileSync(log, JSON.stringify({ state, env: process.env }) + '\\n');
writeFileSync(join(process.env.SVEGA_EVIDENCE_DIR, 'screen.txt'), 'screen: ' + state);
writeFileSync(process.env.SVEGA_OBSERVED_JSON, JSON.stringify({ state, extra: true }));
process.exit(state === 'broken' ? 1 : 0);
`;

interface Fixture {
  readonly options: VerifiedCandidateOptions;
  readonly parent: string;
  readonly root: string;
  readonly spawnLog: string;
  readonly feature: Feature;
  readonly driver: Driver;
  readonly commit: (branch: string, files: Readonly<Record<string, string>>) => Promise<string>;
}

const git = (cwd: string, ...args: string[]): string => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
const parents: string[] = [];

test.after(async () => {
  await Promise.all(parents.map((parent) => rm(parent, { recursive: true, force: true })));
});

async function fixture(headFiles: Readonly<Record<string, string>> = { 'src/app.txt': 'fixed\n' }): Promise<Fixture> {
  const parent = await mkdtemp(join(await realpath(tmpdir()), 'svega-verified-candidate-'));
  parents.push(parent);
  const root = join(parent, 'repo');
  const script = join(parent, 'driver.mjs');
  const spawnLog = join(parent, 'spawns.log');
  await writeFile(script, driverScript);
  git(parent, 'init', '-q', '-b', 'main', root);
  git(root, 'config', 'user.email', 'test@example.com');
  git(root, 'config', 'user.name', 'Test');
  const commit = async (branch: string, files: Readonly<Record<string, string>>): Promise<string> => {
    if (git(root, 'branch', '--show-current') !== branch) git(root, 'checkout', '-q', branch);
    for (const [path, content] of Object.entries(files)) {
      await mkdir(dirname(join(root, path)), { recursive: true });
      await writeFile(join(root, path), content);
    }
    git(root, 'add', '.');
    git(root, 'commit', '-q', '-m', 'change');
    return git(root, 'rev-parse', 'HEAD');
  };
  const baseSha = await commit('main', { 'src/app.txt': 'broken\n', 'README.md': 'readme\n' });
  git(root, 'branch', 'head');
  const headSha = await commit('head', headFiles);
  git(root, 'checkout', '-q', 'main');
  const feature: Feature = {
    id: 'app', coveredFiles: ['src'], driverId: 'cli', scenario: 'app starts', required: true, origin: trusted,
  };
  const driver: Driver = {
    id: 'cli', kind: 'cli',
    exercise: `${JSON.stringify(process.execPath)} ${JSON.stringify(script)} ${JSON.stringify(spawnLog)}`,
    evidenceGlob: ['screen.txt'],
    envTemplate: { SVEGA_EXPECTED_JSON: '{"extra":true,"state":"fixed"}' },
    origin: trusted,
  };
  const options: VerifiedCandidateOptions = {
    repoRoot: root, cacheRoot: join(parent, 'cache'), baseSha, headSha, trunkSha: baseSha,
    ownerId: 'builder', verifierId: 'reviewer', signingKey, policyDigest: 'e'.repeat(64),
    featureMap: [feature], drivers: [driver], isTrusted: (origin) => origin.packId === 'trusted', bug: false,
  };
  return { options, parent, root, spawnLog, feature, driver, commit };
}

async function spawns(log: string): Promise<readonly { readonly state: string; readonly env: Readonly<Record<string, string>> }[]> {
  if (!existsSync(log)) return [];
  const lines = (await readFile(log, 'utf8')).trim().split('\n');
  return lines.map((line) => JSON.parse(line) as { state: string; env: Record<string, string> });
}

test('G3a declines before spawning when a required feature cannot be trusted or identified', async () => {
  const { options, spawnLog, feature, driver } = await fixture();
  const cases: readonly [string, Partial<VerifiedCandidateOptions>, RegExp][] = [
    ['no map', { featureMap: [] }, /No feature map/],
    ['optional only', { featureMap: [{ ...feature, required: false }] }, /No required feature covers: src\/app\.txt/],
    ['untrusted entry', { featureMap: [{ ...feature, origin: untrusted }] }, /app.*not trusted/],
    ['untrusted driver', { drivers: [{ ...driver, origin: untrusted }] }, /driver cli is not trusted/i],
    ['missing driver', { drivers: [] }, /exactly one driver/],
    ['ambiguous driver', { drivers: [driver, driver] }, /exactly one driver/],
    ['ambiguous feature', { featureMap: [feature, feature] }, /more than once/],
    ['blank feature id', { featureMap: [{ ...feature, id: ' ' }] }, /blank/],
    ['blank driver id', { featureMap: [{ ...feature, driverId: '' }] }, /blank/],
    ['blank scenario', { featureMap: [{ ...feature, scenario: ' ' }] }, /blank/],
    ['missing expected', { drivers: [{ ...driver, envTemplate: {} }] }, /expected JSON/],
    ['malformed expected', { drivers: [{ ...driver, envTemplate: { SVEGA_EXPECTED_JSON: '{no' } }] }, /expected JSON/],
  ];
  for (const [name, change, reason] of cases) {
    const result = await issueVerifiedCandidate({ ...options, ...change });
    assert.equal(result.valid, false, name);
    assert.match(result.reasons.join('\n'), reason, name);
    assert.equal(result.receiptPath, undefined, name);
    assert.equal(existsSync(spawnLog), false, name);
  }
});

test('G3a selects only required features touched by the change and reports uncovered paths', async () => {
  const { options, spawnLog, feature } = await fixture({ 'src/app.txt': 'fixed\n', 'README.md': 'changed\n' });
  const unrelated: Feature = { id: '', coveredFiles: ['docs'], driverId: '', required: true, origin: untrusted };
  const result = await issueVerifiedCandidate({ ...options, featureMap: [feature, unrelated] });
  assert.deepEqual(result.requiredFeatures, ['app']);
  assert.deepEqual(result.uncoveredPaths, ['README.md']);
  assert.deepEqual(result.reasons, ['No required feature covers: README.md']);
  assert.match(result.candidateTreeSha, /^[0-9a-f]{40}$/);
  assert.equal(existsSync(spawnLog), false);
});

test('G3a declines when the candidate checkout would select less than the reviewed change', async () => {
  const { options, spawnLog } = await fixture();
  const result = await issueVerifiedCandidate({ ...options, trunkSha: options.headSha });
  assert.match(result.reasons.join('\n'), /differ between the reviewed change and the candidate checkout/);
  assert.deepEqual(result.requiredFeatures, ['app']);
  assert.equal(existsSync(spawnLog), false);
});

test('O1 declines before spawning when the two diffs select different required features', async () => {
  const { options, root, spawnLog, feature, commit } = await fixture();
  const flag = (state: string): string => `${state}\n${'unchanged detail\n'.repeat(30)}`;
  const baseSha = await commit('main', { 'src/flag.txt': flag('off') });
  git(root, 'branch', 'topic');
  const headSha = await commit('topic', { 'src/flag.txt': flag('on') });
  git(root, 'checkout', '-q', 'main');
  await mkdir(join(root, 'lib'));
  git(root, 'mv', 'src/flag.txt', 'lib/flag.txt');
  const trunkSha = await commit('main', {});
  const both: Feature = { ...feature, coveredFiles: ['src', 'lib'] };
  for (const [id, path] of [['checkout-only', 'lib'], ['reviewed-only', 'src']] as const) {
    const featureMap = [both, { ...feature, id, coveredFiles: [path] }];
    const input = { ...options, baseSha, headSha, trunkSha, featureMap };
    for (const run of [issueVerifiedCandidate, checkVerifiedCandidate]) {
      const result = await run(input);
      assert.deepEqual(result.reasons, ['Required features differ between the reviewed change and the candidate checkout.'], id);
      assert.deepEqual(result.requiredFeatures, ['app', id]);
      assert.equal(existsSync(spawnLog), false, id);
    }
  }
});

test('G3b runs selected drivers on the merged candidate without keys, oracles, or caller writes', async () => {
  const { options, root, spawnLog, commit } = await fixture();
  const trunkSha = await commit('main', { 'README.md': 'trunk moved\n' });
  const callerHead = git(root, 'rev-parse', 'HEAD');
  const result = await issueVerifiedCandidate({ ...options, trunkSha });
  assert.equal(result.valid, true, result.reasons.join(' '));
  const [run, ...others] = await spawns(spawnLog);
  assert.equal(others.length, 0);
  assert.equal(run?.state, 'fixed');
  const env = JSON.stringify(run?.env);
  assert.equal(env.includes(signingKey), false);
  assert.equal(Object.keys(run?.env ?? {}).some((name) => /EXPECTED|BEFORE/.test(name)), false);
  assert.equal(git(root, 'rev-parse', 'HEAD'), callerHead);
  assert.equal(git(root, 'status', '--porcelain', '--untracked-files=all'), '');
});

test('G3b declines when a selected driver does not observe the expected result', async () => {
  const { options, spawnLog } = await fixture({ 'src/app.txt': 'wrong\n' });
  const result = await issueVerifiedCandidate(options);
  assert.equal(result.valid, false);
  assert.match(result.reasons.join('\n'), /app: Observed JSON does not match the expected value/);
  assert.deepEqual(result.coveredFeatures, []);
  assert.equal(result.receiptPath, undefined);
  assert.equal((await spawns(spawnLog)).length, 1);
});

test('G4a issues a signed receipt under the external cache for the PR head', async () => {
  const { options, parent } = await fixture();
  const result = await issueVerifiedCandidate(options);
  assert.deepEqual(result.reasons, []);
  assert.equal(result.valid, true);
  assert.deepEqual(result.coveredFeatures, ['app']);
  const receiptPath = join(parent, 'cache', 'verified-candidates', options.headSha, 'receipt.json');
  assert.equal(result.receiptPath, receiptPath);
  const serialized = await readFile(receiptPath, 'utf8');
  for (const secret of [signingKey, 'SVEGA_EXPECTED_JSON', parent]) assert.equal(serialized.includes(secret), false, secret);
  const stored = JSON.parse(serialized) as {
    receipt: { body: Record<string, unknown>; proof: { signature?: string } };
    observations: readonly { observed: string; artifacts: readonly { ref: string }[] }[];
  };
  assert.equal(stored.receipt.body['headSha'], options.headSha);
  assert.equal(stored.receipt.body['candidateTreeSha'], result.candidateTreeSha);
  assert.match(stored.receipt.proof.signature ?? '', /^[0-9a-f]{64}$/);
  const [observation] = stored.observations;
  const read = (ref: string): Promise<string> => readFile(join(dirname(receiptPath), ref), 'utf8');
  assert.equal(await read(observation?.observed ?? ''), '{"extra":true,"state":"fixed"}');
  assert.equal(await read(observation?.artifacts[0]?.ref ?? ''), 'screen: fixed');
});

test('G4a declines before spawning without a key, two identities, or a policy digest', async () => {
  const { options, spawnLog } = await fixture();
  const { signingKey: _key, ...keyless } = options;
  const cases: readonly [VerifiedCandidateOptions, RegExp][] = [
    [keyless, /signing key/],
    [{ ...options, signingKey: ' ' }, /signing key/],
    [{ ...options, verifierId: ' Builder ' }, /two named identities/],
    [{ ...options, ownerId: '' }, /two named identities/],
    [{ ...options, policyDigest: '' }, /policy digest/],
  ];
  for (const [input, reason] of cases) {
    const result = await issueVerifiedCandidate(input);
    assert.match(result.reasons.join('\n'), reason);
    assert.equal(existsSync(spawnLog), false);
  }
});

test('G4a leaves no receipt for a head after a later failed run', async () => {
  const { options, driver } = await fixture();
  const first = await issueVerifiedCandidate(options);
  assert.equal(first.valid, true);
  const failing = { ...driver, envTemplate: { SVEGA_EXPECTED_JSON: '{"state":"other"}' } };
  const second = await issueVerifiedCandidate({ ...options, drivers: [failing] });
  assert.equal(second.valid, false);
  assert.equal(existsSync(first.receiptPath ?? ''), false);
});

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
    [{ featureMap: [{ ...feature, scenario: 'another scenario' }] }, /does not require/],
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
  const headSha = await commit('head', { 'src/more.txt': 'more\n' });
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

const swapScript = `
import { mkdirSync, readdirSync, renameSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
const [target, replacement, link, ...kept] = process.argv.slice(2);
renameSync(target, target + '.moved');
mkdirSync(join(replacement, ...kept), { recursive: true });
for (const name of readdirSync(target + '.moved')) {
  if (name !== kept[0]) renameSync(join(target + '.moved', name), join(replacement, name));
}
if (link === 'link') symlinkSync(replacement, target);
`;

async function files(directory: string): Promise<readonly string[]> {
  const entries = await readdir(directory, { recursive: true, withFileTypes: true });
  return entries.filter((entry) => !entry.isDirectory()).map((entry) => join(entry.parentPath, entry.name));
}

test('O3 writes nothing into a cache directory replaced during observation', async () => {
  const { options, parent, driver, spawnLog } = await fixture();
  const swap = join(parent, 'swap.mjs');
  await writeFile(swap, swapScript);
  const chain = ['verified-candidates', options.headSha, 'blobs'];
  const cases = [
    [0, 'directory'], [1, 'link'], [1, 'directory'], [2, 'link'], [2, 'directory'], [3, 'link'], [3, 'directory'],
  ] as const;
  for (const [depth, link] of cases) {
    const name = `${depth}-${link}`;
    const cacheRoot = join(parent, `cache-${name}`);
    const target = join(cacheRoot, ...chain.slice(0, depth));
    const replacement = link === 'link' ? join(parent, `outside-${name}`) : target;
    const command = [process.execPath, swap, target, replacement, link, ...chain.slice(depth)]
      .map((part) => JSON.stringify(part)).join(' ');
    const drivers = [{ ...driver, exercise: `${command} && ${driver.exercise}` }];
    const result = await issueVerifiedCandidate({ ...options, cacheRoot, drivers });
    assert.equal(result.valid, false, name);
    assert.match(result.reasons.join('\n'), /Cache (directory was replaced|path is not a plain directory)/, name);
    assert.equal(result.receiptPath, undefined, name);
    const written = await files(join(replacement, ...chain.slice(depth)));
    assert.deepEqual(written, [], name);
  }
  assert.equal((await spawns(spawnLog)).length, cases.length);
});

const approvedBefore = '{"state":"broken","extra":true}';

function withBefore(driver: Driver, before: string): Driver {
  return { ...driver, envTemplate: { ...driver.envTemplate, SVEGA_BEFORE_JSON: before } };
}

test('G4c keeps the approved failing before-run next to the after success and reloads both', async () => {
  const { options, driver, spawnLog } = await fixture();
  const bug = { ...options, bug: true, drivers: [withBefore(driver, approvedBefore)] };
  const result = await issueVerifiedCandidate(bug);
  assert.deepEqual(result.reasons, []);
  assert.deepEqual((await spawns(spawnLog)).map(({ state }) => state), ['fixed', 'broken']);
  assert.deepEqual(await checkVerifiedCandidate(bug), result);
  assert.deepEqual(await checkVerifiedCandidate({ ...bug, bug: false }), result);
  assert.equal((await spawns(spawnLog)).length, 2);

  const receiptPath = result.receiptPath ?? '';
  const original = await readFile(receiptPath, 'utf8');
  const reasonsFor = async (change: Partial<VerifiedCandidateOptions>): Promise<string> =>
    (await checkVerifiedCandidate({ ...bug, ...change })).reasons.join('\n');
  assert.match(await reasonsFor({ bug: false, drivers: [driver] }), /before-run that policy does not call for/);
  assert.match(await reasonsFor({ drivers: [withBefore(driver, '{"state":"other"}')] }), /before-run differs/);
  const stored = JSON.parse(original) as { observations: { before?: { artifacts: { ref: string }[] } }[] };
  const ref = stored.observations[0]?.before?.artifacts[0]?.ref ?? '';
  assert.equal(await readFile(join(dirname(receiptPath), ref), 'utf8'), 'screen: broken');
  delete stored.observations[0]?.before;
  await writeFile(receiptPath, JSON.stringify(stored));
  assert.match(await reasonsFor({}), /no failing before-run/);
});

test('G4c applies to a trusted before observation even when the change is not labeled a bug', async () => {
  const { options, driver, spawnLog } = await fixture();
  const result = await issueVerifiedCandidate({ ...options, drivers: [withBefore(driver, approvedBefore)] });
  assert.equal(result.valid, true, result.reasons.join(' '));
  assert.equal((await spawns(spawnLog)).length, 2);
});

test('G4c declines before spawning without a usable approved before observation', async () => {
  const { options, driver, feature, spawnLog } = await fixture();
  const { scenario: _scenario, ...unscoped } = feature;
  const cases: readonly [Partial<VerifiedCandidateOptions>, RegExp][] = [
    [{ bug: true }, /approved before observation/],
    [{ drivers: [withBefore(driver, '{no')] }, /approved before observation/],
    [{ drivers: [withBefore(driver, '{"state":"fixed","extra":true}')] }, /approved before observation/],
    [{ bug: true, drivers: [withBefore(driver, approvedBefore)], featureMap: [unscoped] }, /named scenario/],
  ];
  for (const [change, reason] of cases) {
    const result = await issueVerifiedCandidate({ ...options, ...change });
    assert.match(result.reasons.join('\n'), reason);
    assert.equal(existsSync(spawnLog), false);
  }
});

test('G4c declines an unreproduced failure and skips the before-run after a failed exercise', async () => {
  const { options, driver, spawnLog } = await fixture();
  const other = await issueVerifiedCandidate({ ...options, drivers: [withBefore(driver, '{"state":"other"}')] });
  assert.match(other.reasons.join('\n'), /does not match the approved before observation/);
  assert.equal(other.receiptPath, undefined);
  await rm(spawnLog);
  const broken = await fixture({ 'src/app.txt': 'wrong\n' });
  const failed = await issueVerifiedCandidate({
    ...broken.options, drivers: [withBefore(broken.driver, approvedBefore)],
  });
  assert.equal(failed.valid, false);
  assert.deepEqual((await spawns(broken.spawnLog)).map(({ state }) => state), ['wrong']);
});

test('G4d creates nothing through a cache child that redirects into the target checkout', async () => {
  const { options, root, spawnLog } = await fixture();
  const target = join(root, 'redirected');
  await mkdir(target);
  const children = [
    ['runs'], ['verified-candidates'], ['verified-candidates', options.headSha],
    ['verified-candidates', options.headSha, 'blobs'],
  ];
  for (const destination of [target, join(target, 'dangling')]) {
    for (const [index, child] of children.entries()) {
      const cacheRoot = join(dirname(root), `cache-${index}-${destination === target ? 'live' : 'dangling'}`);
      const link = join(cacheRoot, ...child);
      await mkdir(dirname(link), { recursive: true });
      await symlink(destination, link);
      const result = await issueVerifiedCandidate({ ...options, cacheRoot });
      assert.equal(result.valid, false, child.join('/'));
      assert.match(result.reasons.join('\n'), /Cache path is not a plain directory/, child.join('/'));
      assert.deepEqual(await readdir(target), [], child.join('/'));
      assert.equal(existsSync(spawnLog), false, child.join('/'));
    }
  }
});

test('G4d accepts a selected cache root that links to another external directory', async () => {
  const { options, parent } = await fixture();
  await mkdir(join(parent, 'external', 'runs'), { recursive: true });
  await symlink(join(parent, 'external'), join(parent, 'linked-cache'));
  const linked = { ...options, cacheRoot: join(parent, 'linked-cache') };
  const result = await issueVerifiedCandidate(linked);
  assert.equal(result.valid, true, result.reasons.join(' '));
  assert.equal(result.receiptPath, join(parent, 'external', 'verified-candidates', options.headSha, 'receipt.json'));
  assert.deepEqual(await checkVerifiedCandidate(linked), result);
});

const expecting = (driver: Driver, expected: string, before?: string): Driver => ({
  ...driver,
  envTemplate: { SVEGA_EXPECTED_JSON: expected, ...(before === undefined ? {} : { SVEGA_BEFORE_JSON: before }) },
});

test('G4e declines before spawning when an approved number cannot be compared exactly', async () => {
  const { options, driver, spawnLog } = await fixture();
  const exact = '{"extra":true,"state":"fixed"}';
  const cases: readonly [Driver, RegExp][] = [
    [expecting(driver, '{"id":9007199254740993}'), /expected JSON has a number that cannot be compared exactly/],
    [expecting(driver, '[[1e400]]'), /expected JSON has a number that cannot be compared exactly/],
    [expecting(driver, exact, '{"id":1e-400}'), /before observation has a number that cannot be compared exactly/],
  ];
  for (const [changed, reason] of cases) {
    const result = await issueVerifiedCandidate({ ...options, drivers: [changed] });
    assert.equal(result.valid, false, String(reason));
    assert.match(result.reasons.join('\n'), reason);
    assert.equal(result.receiptPath, undefined);
    assert.equal(existsSync(spawnLog), false, String(reason));
  }
});

test('G4e reuses a receipt for an equal spelling and never for a number that only rounds to it', async () => {
  const { options, driver } = await fixture();
  const exercise = `printf '{"rate":0.100,"id":"9007199254740993"}' > "$SVEGA_OBSERVED_JSON"`;
  const rated = (rate: string): VerifiedCandidateOptions => ({
    ...options,
    drivers: [{ ...expecting(driver, `{"id":"9007199254740993","rate":${rate}}`), exercise, evidenceGlob: [] }],
  });
  const issuedResult = await issueVerifiedCandidate(rated('0.1'));
  assert.equal(issuedResult.valid, true, issuedResult.reasons.join(' '));
  assert.deepEqual(await checkVerifiedCandidate(rated('1e-1')), issuedResult);
  const rounded = await checkVerifiedCandidate(rated('0.10000000000000000555'));
  assert.equal(rounded.valid, false);
  assert.match(rounded.reasons.join('\n'), /cannot be compared exactly/);
  assert.equal(rounded.receiptPath, undefined);
});
