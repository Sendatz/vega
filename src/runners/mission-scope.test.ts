import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import type { TestContext } from 'node:test';
import type { AgentRoutingConfig } from '../core/agent-router.js';
import { copyTemplateDirSync, ensureDir, resolveCacheRoot } from '../core/cache.js';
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
  readonly prepare?: (repoRoot: string) => Promise<void>;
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

let cachedScopeBaseTpl: string | undefined;

function getScopeBaseTemplate(): string {
  if (cachedScopeBaseTpl === undefined) {
    const tplRoot = realpathSync(mkdtempSync(join(tmpdir(), 'svega-mscope-tpl-')));
    process.once('exit', () => {
      try {
        rmSync(tplRoot, { recursive: true, force: true });
      } catch {}
    });
    const tplRepo = join(tplRoot, 'repo');
    mkdirSync(tplRepo);
    execFileSync('git', ['init', '--template=', '-q', '-b', 'main'], { cwd: tplRepo });
    execFileSync('git', ['config', 'user.name', 'Scope Test'], { cwd: tplRepo });
    execFileSync('git', ['config', 'user.email', 'scope@example.test'], { cwd: tplRepo });
    writeFileSync(join(tplRepo, 'tracked.txt'), 'tracked.txt\n');
    execFileSync('git', ['add', '.'], { cwd: tplRepo });
    execFileSync('git', ['commit', '-qm', 'Base'], { cwd: tplRepo });
    cachedScopeBaseTpl = tplRepo;
  }
  return cachedScopeBaseTpl;
}

async function mission(t: TestContext, { jobIds = ['fix'], base = [], prepare, budget, build }: Mission) {
  const cache = resolveCacheRoot();
  await ensureDir(cache);
  const directory = await mkdtemp(join(await realpath(cache), 'mission-scope-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  process.env['XDG_CONFIG_HOME'] = join(directory, 'config');
  const repoRoot = join(directory, 'repo');
  copyTemplateDirSync(getScopeBaseTemplate(), repoRoot);
  if (base.length > 0) {
    for (const file of base) await write(repoRoot, file);
    await execGit(repoRoot, ['add', '.']);
    await execGit(repoRoot, ['commit', '--amend', '-qm', 'Base']);
  }
  await prepare?.(repoRoot);
  const reviewed: string[] = [];
  const report = await runMission({
    repoRoot, cacheRoot: join(directory, 'cache'), routing, maxFixRounds: 0, scopeBudget: budget,
    jobs: jobIds.map((id) => ({ id, role: 'implement' })),
    gateVerifier: async () => ({ passed: true, checks: [{
      tool: 'node-test', mode: 'diff-files', status: 'pass', durationMs: 1,
      blocking: [], suppressedBaselineCount: 0, command: 'node --test', execution: 'success',
    }] }),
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

const nfc = 'café';
const nfd = 'café';
const reported = (path: string) => process.platform === 'darwin' ? path.normalize('NFC') : path;

async function stage(cwd: string, file: string): Promise<void> {
  await write(cwd, file, 'tracked.txt\n');
  const blob = (await execGit(cwd, ['hash-object', '-w', 'tracked.txt'])).trim();
  await execGit(cwd, ['-c', 'core.precomposeunicode=false', 'update-index', '--add', '--cacheinfo', `100644,${blob},${file}`]);
}

function tracking(...files: readonly string[]) {
  return async (repoRoot: string) => {
    for (const file of files) await stage(repoRoot, file);
    await execGit(repoRoot, ['commit', '-qm', 'Both spellings']);
  };
}

function outside(...files: readonly string[]) {
  return blocked(...files.map((file) => `${file}: not-allowed`));
}

test('accepts an owned path Git reports in another Unicode form only for the same file', async (t) => {
  let aliases = false;
  const written: Readonly<Record<string, readonly string[]>> = {
    file: [`${nfd}.txt`],
    directory: [`${nfd}/a.txt`],
    case: [`${nfd}.txt`],
    sibling: [`${nfd}.txt`, `${nfd}-not.txt`],
    'file-as-directory': [`${nfd}.txt`],
  };
  const { report } = await mission(t, {
    jobIds: Object.keys(written),
    budget: owning({
      file: [`${nfd}.txt`],
      directory: [`${nfd}/`],
      case: ['Café.txt'],
      sibling: [`${nfd}.txt`],
      'file-as-directory': [`${nfd}.txt/`],
    }),
    build: async (cwd, jobId) => {
      for (const file of written[jobId] ?? []) await write(cwd, file);
      if (jobId === 'file') aliases = existsSync(join(cwd, `${nfc}.txt`));
    },
  });
  const same = (file: string) => aliases || reported(file).startsWith(nfd) ? approved : outside(reported(file));
  assert.deepEqual(attempts(report), [
    same(`${nfd}.txt`),
    same(`${nfd}/a.txt`),
    outside(reported(`${nfd}.txt`)),
    outside(reported(`${nfd}-not.txt`)),
    outside(reported(`${nfd}.txt`)),
  ]);
});

test('denies another Unicode form for a removed or redirected owned path', async (t) => {
  let aliases = false;
  const { report } = await mission(t, {
    jobIds: ['redirected', 'removed'],
    base: [`${nfc}.old`],
    budget: owning({ redirected: [`${nfd}.txt`], removed: [`${nfd}.old`] }),
    build: async (cwd, jobId) => {
      if (jobId === 'removed') return rm(join(cwd, `${nfc}.old`));
      await symlink('tracked.txt', join(cwd, `${nfd}.txt`));
      aliases = existsSync(join(cwd, `${nfc}.txt`));
    },
  });
  assert.deepEqual(attempts(report), [
    aliases || !reported(`${nfd}.txt`).startsWith(nfd) ? outside(reported(`${nfd}.txt`)) : approved,
    outside(`${nfc}.old`),
  ]);
});

test('keeps distinct Unicode spellings apart when precomposition is disabled', async (t) => {
  const { report } = await mission(t, {
    jobIds: ['literal', 'other'],
    prepare: async (repoRoot) => { await execGit(repoRoot, ['config', 'core.precomposeunicode', 'false']); },
    budget: owning({ literal: [`${nfd}.txt`], other: [`${nfc}.txt`] }),
    build: (cwd) => write(cwd, `${nfd}.txt`),
  });
  assert.deepEqual(attempts(report), [approved, outside(`${nfd}.txt`)]);
});

test('denies another Unicode form when the base tracks both spellings of the owned file', async (t) => {
  let aliases = false;
  const { report } = await mission(t, {
    prepare: tracking(`${nfc}.txt`, `${nfd}.txt`),
    budget: owning({ fix: [`${nfd}.txt`] }),
    build: async (cwd) => {
      await write(cwd, `${nfd}.txt`, 'changed\n');
      aliases = existsSync(join(cwd, `${nfc}.txt`)) && process.platform === 'darwin';
    },
  });
  assert.deepEqual(attempts(report), [aliases ? outside(`${nfc}.txt`) : approved]);
});

test('denies another Unicode form when a tree tracks both spellings of an owned directory', async (t) => {
  const written: Readonly<Record<string, string>> = { base: `${nfd}/new.txt`, prepared: `${nfd}-late/new.txt` };
  let aliases = false;
  const { report } = await mission(t, {
    jobIds: ['base', 'prepared'],
    prepare: tracking(`${nfc}/one.txt`, `${nfd}/two.txt`),
    budget: owning({ base: [`${nfd}/`], prepared: [`${nfd}-late/`] }),
    build: async (cwd, jobId) => {
      await write(cwd, written[jobId] ?? '');
      if (jobId === 'base') aliases = existsSync(join(cwd, `${nfc}/new.txt`));
      else await stage(cwd, `${nfd}-late/staged.txt`);
    },
  });
  const [base, prepared] = attempts(report);
  if (aliases && process.platform === 'darwin') {
    assert.deepEqual(base, outside(`${nfc}/new.txt`, `${nfc}/two.txt`));
    assert.deepEqual(prepared, outside(`${nfc}-late/new.txt`, `${nfc}-late/staged.txt`, `${nfc}/two.txt`));
  } else assert.deepEqual([base, prepared], [approved, approved]);
});
