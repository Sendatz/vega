import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import test from 'node:test';
import type { TestContext } from 'node:test';
import type { AgentRoutingConfig } from '../core/agent-router.js';
import { ensureDir, resolveCacheRoot } from '../core/cache.js';
import { execGit } from '../core/git.js';
import { runMission } from './mission.js';
import type { MissionReport, MissionScopeBudget } from './mission.js';

for (const name of Object.keys(process.env)) if (name.startsWith('GIT_')) delete process.env[name];
process.env['GIT_CONFIG_NOSYSTEM'] = '1';
process.env['GIT_CONFIG_GLOBAL'] = '/dev/null';

const routing: AgentRoutingConfig = {
  version: 1,
  targets: [{ id: 'builder', harness: 'codex' }, { id: 'reviewer', harness: 'claude' }],
  strategy: { kind: 'by-role', roles: { implement: 'builder', review: 'reviewer' }, fallback: 'builder' },
};

interface Mission {
  readonly jobIds?: readonly string[];
  readonly base?: readonly string[];
  readonly budget: MissionScopeBudget;
  readonly build: (cwd: string, jobId: string) => Promise<void>;
}

async function write(cwd: string, file: string, content = `${file}\n`): Promise<void> {
  await mkdir(dirname(join(cwd, file)), { recursive: true });
  await writeFile(join(cwd, file), content);
}

async function move(cwd: string, from: string, to: string): Promise<void> {
  await mkdir(dirname(join(cwd, to)), { recursive: true });
  await rename(join(cwd, from), join(cwd, to));
}

function owning(jobAllowedPaths: Readonly<Record<string, readonly string[]>>, global: MissionScopeBudget = {}) {
  return { ...global, jobAllowedPaths };
}

async function mission(t: TestContext, { jobIds = ['fix'], base = [], budget, build }: Mission) {
  const cache = resolveCacheRoot();
  await ensureDir(cache);
  const directory = await mkdtemp(join(await realpath(cache), 'mission-scope-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  process.env['XDG_CONFIG_HOME'] = join(directory, 'config');
  const repoRoot = join(directory, 'repo');
  await execGit(directory, ['init', '-q', repoRoot]);
  await execGit(repoRoot, ['config', 'user.name', 'Scope Test']);
  await execGit(repoRoot, ['config', 'user.email', 'scope@example.test']);
  for (const file of ['tracked.txt', ...base]) await write(repoRoot, file);
  await execGit(repoRoot, ['add', '.']);
  await execGit(repoRoot, ['commit', '-qm', 'Base']);
  const reviewed: string[] = [];
  const report = await runMission({
    repoRoot, cacheRoot: join(directory, 'cache'), routing, maxFixRounds: 0, scopeBudget: budget,
    jobs: jobIds.map((id) => ({ id, role: 'implement' })),
    gateVerifier: async () => ({ passed: true }),
    executor: async ({ stdin, cwd }) => {
      const [, stage, jobId = ''] = /^(Implement|Independently review) job (\S+)/.exec(stdin ?? '') ?? [];
      if (stage === 'Implement') await build(cwd, jobId);
      else reviewed.push(jobId);
      return { exitCode: 0, stdout: JSON.stringify({ verdict: 'approve', summary: 'Approved' }), stderr: '' };
    },
  });
  return { report, reviewed };
}

function attempts(report: MissionReport) {
  return report.jobs.map((job) => job.attempts.map(({ stage, approved, summary, blockingReasons }) =>
    ({ stage, approved, summary, blockingReasons })));
}

const approved = [{ stage: 'verifier', approved: true, summary: 'Approved', blockingReasons: [] }];

function blocked(...blockingReasons: string[]) {
  return [{ stage: 'gate', approved: false, summary: 'Mission scope budget exceeded', blockingReasons }];
}

test('blocks untracked, nested, removed and lookalike paths outside literal job ownership', async (t) => {
  const { report, reviewed } = await mission(t, {
    base: ['src/keep.ts', 'app/[id]/page.tsx', 'app/i/page.tsx'],
    budget: owning({ fix: ['lib', 'docs/', 'notes/', 'app/[id]/page.tsx', 'src\\keep.ts', 'Case.txt'] }),
    build: async (cwd) => {
      for (const file of [
        'lib/deep/new.ts', 'docs/nested/guide.md', 'app/[id]/page.tsx', 'app/i/page.tsx',
        'lib\\evil.ts', 'libx.ts', 'notes', 'src/keep.ts', 'case.txt',
      ]) await write(cwd, file, 'changed\n');
      await rm(join(cwd, 'tracked.txt'));
    },
  });
  assert.equal(report.status, 'fail');
  assert.deepEqual(attempts(report), [blocked(
    'app/i/page.tsx: not-allowed', 'case.txt: not-allowed', 'lib\\evil.ts: not-allowed', 'libx.ts: not-allowed',
    'notes: not-allowed', 'src/keep.ts: not-allowed', 'tracked.txt: not-allowed',
  )]);
  assert.deepEqual(reviewed, []);
});

test('blocks the unowned side of a rename in either direction', async (t) => {
  const { report, reviewed } = await mission(t, {
    base: ['owned/leaving.txt', 'other/arriving.txt'],
    budget: owning({ fix: ['owned/'] }),
    build: async (cwd) => {
      await move(cwd, 'owned/leaving.txt', 'other/left.txt');
      await move(cwd, 'other/arriving.txt', 'owned/arrived.txt');
    },
  });
  assert.deepEqual(attempts(report), [blocked('other/arriving.txt: not-allowed', 'other/left.txt: not-allowed')]);
  assert.deepEqual(reviewed, []);
});

test('passes a move inside owned paths on to the verifier', async (t) => {
  const { report, reviewed } = await mission(t, {
    base: ['owned/before.txt'],
    budget: owning({ fix: ['owned'] }),
    build: (cwd) => move(cwd, 'owned/before.txt', 'owned/nested/after.txt'),
  });
  assert.equal(report.status, 'pass', JSON.stringify(report.jobs));
  assert.deepEqual(attempts(report), [approved]);
  assert.deepEqual(reviewed, ['fix']);
});

test('applies each job own entry, with an empty list denying every change', async (t) => {
  const { report, reviewed } = await mission(t, {
    jobIds: ['constructor', 'open', 'scoped'],
    budget: owning({ constructor: [], scoped: ['scoped.txt'] }),
    build: (cwd, jobId) => write(cwd, `${jobId}.txt`),
  });
  assert.deepEqual(attempts(report), [blocked('constructor.txt: not-allowed'), approved, approved]);
  assert.deepEqual(reviewed, ['open', 'scoped']);
});

test('leaves jobs without an own entry unrestricted', async (t) => {
  const inherited: Record<string, readonly string[]> = Object.create({ fix: [] });
  const { report, reviewed } = await mission(t, {
    jobIds: ['constructor', 'fix'],
    budget: owning(inherited),
    build: (cwd, jobId) => write(cwd, `${jobId}.txt`),
  });
  assert.equal(report.status, 'pass', JSON.stringify(report.jobs));
  assert.deepEqual(reviewed, ['constructor', 'fix']);
});

test('lists ownership reasons ahead of the global scope and line limit', async (t) => {
  const { report, reviewed } = await mission(t, {
    budget: owning({ fix: ['tracked.txt'] }, { forbiddenPaths: ['secret.txt'], maxDiffLines: 1 }),
    build: (cwd) => write(cwd, 'secret.txt', 'one\ntwo\n'),
  });
  assert.deepEqual(attempts(report), [blocked(
    'secret.txt: not-allowed', 'secret.txt: forbidden', 'changed lines 2 exceed budget 1',
  )]);
  assert.deepEqual(reviewed, []);
});

test('keeps the global line limit on changes a job owns', async (t) => {
  const { report, reviewed } = await mission(t, {
    budget: owning({ fix: ['tracked.txt'] }, { maxDiffLines: 1 }),
    build: (cwd) => write(cwd, 'tracked.txt', 'one\ntwo\n'),
  });
  assert.deepEqual(attempts(report), [blocked('changed lines 3 exceed budget 1')]);
  assert.deepEqual(reviewed, []);
});
