import { execFileSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { copyDirSync, ensureDir, resolveCacheRoot } from '../core/cache.js';
import { tryExecFixtureGitSync as tryExecGitSyncInProcess } from '../core/git-operations.test.fixture.js';
import { withoutReceiptSigningKeys } from '../core/signing-env.js';
import type { PackOrigin } from '../types.js';
import type { VerifiedCandidateOptions } from './candidate-evaluation.js';

for (const name of Object.keys(process.env)) {
  if (name.startsWith('GIT_')) delete process.env[name];
}
process.env.GIT_CONFIG_GLOBAL = '/dev/null';
process.env.GIT_CONFIG_NOSYSTEM = '1';
process.env.GIT_ATTR_NOSYSTEM = '1';

export const trusted: PackOrigin = { packId: 'trusted', scope: 'repo' };
export const requiredFeatures = ['flag', 'source', 'destination'];

export function feature(id: string, ...coveredFiles: string[]): VerifiedCandidateOptions['featureMap'][number] {
  return { id, coveredFiles, driverId: 'cli', required: true, origin: trusted };
}

export function git(cwd: string, ...args: string[]): string {
  const full = [
    '-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'core.attributesFile=/dev/null', ...args,
  ];
  const env = withoutReceiptSigningKeys(process.env);
  return (tryExecGitSyncInProcess(cwd, full, env) ?? execFileSync('git', full, { cwd, encoding: 'utf8', env })).trim();
}

let cachedEvalTpl: {
  readonly dir: string;
  readonly baseSha: string;
  readonly headSha: string;
  readonly trunkSha: string;
  readonly candidateTreeSha: string;
} | undefined;

function getEvalTemplate() {
  if (cachedEvalTpl === undefined) {
    const tplRoot = realpathSync(mkdtempSync(join(tmpdir(), 'svega-cand-eval-tpl-')));
    process.once('exit', () => {
      try { rmSync(tplRoot, { recursive: true, force: true }); } catch {}
    });
    const repoRoot = join(tplRoot, 'target');
    git(tplRoot, 'init', '-q', '--template=', '-b', 'main', repoRoot);
    const commit = (message: string): string => {
      git(repoRoot, 'add', '-A');
      git(repoRoot, 'commit', '-qm', message);
      return git(repoRoot, 'rev-parse', 'HEAD');
    };
    writeFileSync(join(repoRoot, 'flag.txt'), 'disabled\n');
    writeFileSync(join(repoRoot, 'old.txt'), 'unchanged content\n');
    const baseSha = commit('base');
    git(repoRoot, 'checkout', '-qb', 'topic');
    git(repoRoot, 'mv', 'old.txt', 'new.txt');
    writeFileSync(join(repoRoot, 'flag.txt'), 'enabled\n');
    const headSha = commit('rename and enable');
    git(repoRoot, 'checkout', '-q', 'main');
    git(repoRoot, 'mv', 'flag.txt', 'live.txt');
    writeFileSync(join(repoRoot, 'trunk-only.txt'), 'trunk\n');
    const trunkSha = commit('move flag');
    const candidateTreeSha = git(repoRoot, 'merge-tree', '--write-tree', trunkSha, headSha);
    cachedEvalTpl = { dir: repoRoot, baseSha, headSha, trunkSha, candidateTreeSha };
  }
  return cachedEvalTpl;
}

export async function fixture(t: TestContext) {
  const cache = resolveCacheRoot();
  await ensureDir(cache);
  const root = await realpath(await mkdtemp(join(cache, 'candidate evaluation ')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const repoRoot = join(root, 'target');
  const cacheRoot = join(root, 'candidate cache');
  const tpl = getEvalTemplate();
  copyDirSync(tpl.dir, repoRoot);
  const { baseSha, headSha, trunkSha, candidateTreeSha } = tpl;
  const options: VerifiedCandidateOptions = {
    repoRoot, cacheRoot, baseSha, headSha, trunkSha,
    ownerId: 'owner', verifierId: 'reviewer', policyDigest: 'a'.repeat(64), signingKey: 'test-only', bug: false,
    featureMap: [feature('flag', 'flag.txt', 'live.txt'), feature('source', 'old.txt'), feature('destination', 'new.txt')],
    drivers: [{
      id: 'cli', kind: 'cli', exercise: 'exercise-app', origin: trusted, envTemplate: { SVEGA_EXPECTED_JSON: 'true' },
    }],
    isTrusted: (origin) => origin.packId === trusted.packId,
  };
  return { options, candidateTreeSha };
}
