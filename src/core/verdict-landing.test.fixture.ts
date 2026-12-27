import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { TestContext } from 'node:test';
import type { VerdictRecord } from '../types.js';
import { copyDirSync, resolveCacheRoot } from './cache.js';
import { execFixtureGit, isFixtureSetupCommand } from './git-setup.test.fixture.js';
import { execGit, tryCommitAllLooseSync, tryExecGitSyncInProcess, tryResolveLooseCommit } from './git.js';
import { computeGitPatchId } from './verdict-ledger.js';

for (const name of Object.keys(process.env)) {
  if (name.startsWith('GIT_')) delete process.env[name];
}
process.env.GIT_CONFIG_NOSYSTEM = '1';
process.env.GIT_CONFIG_GLOBAL = '/dev/null';
process.env.GIT_ATTR_NOSYSTEM = '1';

export type VerdictInput = Omit<VerdictRecord, 'recordedAt'>;

export function verdictInput(overrides: Partial<VerdictInput> = {}): VerdictInput {
  return {
    prRef: '#42', headSha: 'original', baseSha: 'base', patchId: 'patch', ownerId: 'owner',
    verifierId: 'verifier', decision: 'pass', summary: 'Observed expected output',
    liveEvidence: ['evidence/receipt.json'], gateSummary: 'All checks passed', gateLoosening: [],
    ...overrides,
  };
}

export const loosened = [{ kind: 'deleted-test', file: 'lib.test.ts', detail: 'Deleted test file' }] satisfies VerdictInput['gateLoosening'];
export const countersignInput = {
  signedBy: 'root', reason: 'Reviewed test replacement', verifierProofRef: 'evidence/root.json', patchId: 'patch',
};

let cachedVerdictRepoTemplate: string | undefined;

function ensureVerdictRepoTemplate(): string {
  if (cachedVerdictRepoTemplate === undefined) {
    const tplRoot = realpathSync(mkdtempSync(join(tmpdir(), 'svega-verdict-tpl-')));
    process.once('exit', () => {
      try {
        rmSync(tplRoot, { recursive: true, force: true });
      } catch {}
    });
    const tplRepo = join(tplRoot, 'repo');
    mkdirSync(tplRepo);
    const gitEnv: NodeJS.ProcessEnv = {
      PATH: process.env.PATH,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_ATTR_NOSYSTEM: '1',
    };
    const runTplGit = (args: readonly string[]) => {
      if (tryExecGitSyncInProcess(tplRepo, args, gitEnv) === undefined) {
        execFileSync('git', args, { cwd: tplRepo, env: gitEnv });
      }
    };
    runTplGit(['init', '--template=', '-qb', 'main']);
    runTplGit(['config', 'user.name', 'Verdict Test']);
    runTplGit(['config', 'user.email', 'verdict@example.test']);
    runTplGit(['config', 'commit.gpgSign', 'false']);
    runTplGit(['config', 'core.hooksPath', '/dev/null']);
    cachedVerdictRepoTemplate = tplRepo;
  }
  return cachedVerdictRepoTemplate;
}

export async function fixture(t: TestContext) {
  const cache = resolveCacheRoot();
  await mkdir(cache, { recursive: true });
  const directory = await mkdtemp(join(cache, 'verdict-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const repo = join(directory, 'repo');
  copyDirSync(ensureVerdictRepoTemplate(), repo);
  const git = async (...args: string[]) => (isFixtureSetupCommand(args) ? execFixtureGit : execGit)(repo, args);
  const commit = async (files: Record<string, string | null>) => {
    for (const [path, content] of Object.entries(files)) {
      const file = join(repo, path);
      if (content === null) {
        await rm(file);
      } else {
        await mkdir(dirname(file), { recursive: true });
        await writeFile(file, content);
      }
    }
    const fastCommit = tryCommitAllLooseSync(repo, { message: 'fixture change', authorName: 'Verdict Test', authorEmail: 'verdict@example.test' });
    if (fastCommit !== undefined) return fastCommit;
    await git('add', '-A');
    await git('commit', '-m', 'fixture change');
    const fast = await tryResolveLooseCommit(repo, 'HEAD');
    return typeof fast === 'string' ? fast : (await git('rev-parse', 'HEAD')).trim();
  };
  return { repo, git, commit, ledger: join(directory, 'evidence', 'verdicts.json') };
}

export async function diverged(
  t: TestContext,
  feature: Record<string, string | null>,
  trunk: Record<string, string | null>,
  initial: Record<string, string | null> = { 'lib.ts': 'export const value = 1;\n' },
) {
  const { repo, git, commit, ledger } = await fixture(t);
  const baseRef = await commit(initial);
  await git('checkout', '-b', 'feature');
  const headRef = await commit(feature);
  await git('checkout', 'main');
  const trunkRef = await commit(trunk);
  const currentPatchId = await computeGitPatchId(repo, baseRef, headRef);
  const record = {
    ...verdictInput({ headSha: headRef, patchId: currentPatchId, baseSha: baseRef }),
    recordedAt: new Date().toISOString(),
  };
  return {
    worktreeRoot: repo, baseRef, headRef, trunkRef, rebasedCount: 0,
    verdictRecord: record, currentHeadSha: headRef, currentPatchId, ledger,
  };
}
