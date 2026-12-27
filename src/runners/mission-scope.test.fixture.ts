import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { TestContext } from 'node:test';
import type { AgentRoutingConfig } from '../core/agent-router.js';
import { copyTemplateDirSync } from '../core/cache.js';
import { execFixtureGit } from '../core/git-setup.test.fixture.js';
import { execGit, tryExecGitSyncInProcess } from '../core/git.js';
import { runMission } from './mission.js';
import type { MissionReport, MissionScopeBudget } from './mission.js';

for (const name of Object.keys(process.env)) if (name.startsWith('GIT_')) delete process.env[name];
process.env['GIT_CONFIG_NOSYSTEM'] = '1';
process.env['GIT_CONFIG_GLOBAL'] = '/dev/null';
process.env['GIT_ATTR_NOSYSTEM'] = '1';

const routing: AgentRoutingConfig = {
  version: 1,
  targets: [{ id: 'builder', harness: 'codex' }, { id: 'reviewer', harness: 'claude' }],
  strategy: { kind: 'by-role', roles: { implement: 'builder', review: 'reviewer' }, fallback: 'builder' },
};

export interface Mission {
  readonly jobIds?: readonly string[];
  readonly base?: readonly string[];
  readonly prepare?: (repoRoot: string) => Promise<void>;
  readonly budget: MissionScopeBudget;
  readonly build: (cwd: string, jobId: string) => Promise<void>;
}

export async function write(cwd: string, file: string, content = `${file}\n`): Promise<void> {
  await mkdir(dirname(join(cwd, file)), { recursive: true });
  await writeFile(join(cwd, file), content);
}

export async function move(cwd: string, from: string, to: string): Promise<void> {
  await mkdir(dirname(join(cwd, to)), { recursive: true });
  await rename(join(cwd, from), join(cwd, to));
}

export function owning(jobAllowedPaths: Readonly<Record<string, readonly string[]>>, global: MissionScopeBudget = {}) {
  return { ...global, jobAllowedPaths };
}

let cachedScopeBaseTpl: string | undefined;

function runTplGit(cwd: string, args: readonly string[]): void {
  if (tryExecGitSyncInProcess(cwd, args) === undefined) {
    execFileSync('git', args, { cwd });
  }
}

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
    runTplGit(tplRepo, ['init', '--template=', '-q', '-b', 'main']);
    runTplGit(tplRepo, ['config', 'user.name', 'Scope Test']);
    runTplGit(tplRepo, ['config', 'user.email', 'scope@example.test']);
    writeFileSync(join(tplRepo, 'tracked.txt'), 'tracked.txt\n');
    runTplGit(tplRepo, ['add', '.']);
    runTplGit(tplRepo, ['commit', '-qm', 'Base']);
    cachedScopeBaseTpl = tplRepo;
  }
  return cachedScopeBaseTpl;
}

let cachedShortTmpBase: string | undefined;

async function getShortTmpBase(): Promise<string> {
  if (cachedShortTmpBase === undefined) {
    cachedShortTmpBase = await realpath('/tmp').catch(() => realpath(tmpdir()));
  }
  return cachedShortTmpBase;
}

export async function mission(t: TestContext, { jobIds = ['fix'], base = [], prepare, budget, build }: Mission) {
  const directory = await mkdtemp(join(await getShortTmpBase(), 'ms-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const configHome = process.env['XDG_CONFIG_HOME'];
  t.after(() => {
    if (configHome === undefined) delete process.env['XDG_CONFIG_HOME'];
    else process.env['XDG_CONFIG_HOME'] = configHome;
  });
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

export function attempts(report: MissionReport) {
  return report.jobs.map((job) => job.attempts.map(({ stage, approved, summary, blockingReasons }) =>
    ({ stage, approved, summary, blockingReasons })));
}

export const approved = [{ stage: 'verifier', approved: true, summary: 'Approved', blockingReasons: [] }];

export function blocked(...blockingReasons: string[]) {
  return [{ stage: 'gate', approved: false, summary: 'Mission scope budget exceeded', blockingReasons }];
}

export const nfc = 'café';
export const nfd = 'café';
export const reported = (path: string) => process.platform === 'darwin' ? path.normalize('NFC') : path;

export async function stage(cwd: string, file: string): Promise<void> {
  await write(cwd, file, 'tracked.txt\n');
  const blob = execFixtureGit(cwd, ['hash-object', '-w', '--no-filters', 'tracked.txt']).trim();
  execFixtureGit(cwd, ['-c', 'core.precomposeunicode=false', 'update-index', '--add', '--cacheinfo', `100644,${blob},${file}`]);
}

export function tracking(...files: readonly string[]) {
  return async (repoRoot: string) => {
    for (const file of files) await stage(repoRoot, file);
    await execGit(repoRoot, ['commit', '-qm', 'Both spellings']);
  };
}

export function outside(...files: readonly string[]) {
  return blocked(...files.map((file) => `${file}: not-allowed`));
}
