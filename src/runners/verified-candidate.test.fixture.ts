import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { delimiter, dirname, join } from 'node:path';
import test from 'node:test';
import { ensureDir, resolveCacheRoot } from '../core/cache.js';
import { withoutReceiptSigningKeys } from '../core/signing-env.js';
import type { PackOrigin } from '../types.js';
import type { VerifiedCandidateOptions } from './verified-candidate.js';

for (const name of Object.keys(process.env)) if (name.startsWith('GIT_')) delete process.env[name];
process.env.GIT_CONFIG_GLOBAL = '/dev/null';
process.env.GIT_CONFIG_NOSYSTEM = '1';
process.env.GIT_ATTR_NOSYSTEM = '1';
process.env.PATH = [dirname(process.execPath), process.env.PATH].join(delimiter);

export type Feature = VerifiedCandidateOptions['featureMap'][number];
export type Driver = VerifiedCandidateOptions['drivers'][number];

const trusted: PackOrigin = { packId: 'trusted', scope: 'repo' };
export const untrusted: PackOrigin = { packId: 'untrusted', scope: 'repo' };
export const signingKey = 'signing-key-marker';

export const driverScript = `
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

export function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', env: withoutReceiptSigningKeys(process.env) }).trim();
}

const parents: string[] = [];

test.after(async () => {
  await Promise.all(parents.map((parent) => rm(parent, { recursive: true, force: true })));
});

export async function fixture(headFiles: Readonly<Record<string, string>> = { 'src/app.txt': 'fixed\n' }): Promise<Fixture> {
  const cacheRoot = resolveCacheRoot();
  await ensureDir(cacheRoot);
  const parent = await mkdtemp(join(await realpath(cacheRoot), 'svega-verified-candidate-'));
  parents.push(parent);
  const root = join(parent, 'repo');
  const script = join(parent, 'driver.mjs');
  const spawnLog = join(parent, 'spawns.log');
  await writeFile(script, driverScript);
  git(parent, 'init', '-q', '--template=', '-b', 'main', root);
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
  git(root, 'branch', 'reviewed-topic');
  const headSha = await commit('reviewed-topic', headFiles);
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

export async function spawns(log: string): Promise<readonly { readonly state: string; readonly env: Readonly<Record<string, string>> }[]> {
  if (!existsSync(log)) return [];
  const lines = (await readFile(log, 'utf8')).trim().split('\n');
  return lines.map((line) => JSON.parse(line) as { state: string; env: Record<string, string> });
}
