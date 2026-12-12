import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import type { PackOrigin } from '../types.js';
import { issueVerifiedCandidate, type VerifiedCandidateOptions } from './verified-candidate.js';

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

test('G3b runs selected drivers on the merged candidate without keys, oracles, or caller writes', async () => {
  const { options, root, spawnLog, commit } = await fixture();
  const trunkSha = await commit('main', { 'README.md': 'trunk moved\n' });
  const callerHead = git(root, 'rev-parse', 'HEAD');
  const result = await issueVerifiedCandidate({ ...options, trunkSha });
  assert.doesNotMatch(result.reasons.join('\n'), /did not|does not|exited/);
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
