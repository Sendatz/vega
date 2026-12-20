import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { initEmptyMainGitRepo, runCliInProcess } from './cli-test-runner.test.fixture.js';
import { copyTemplateDirSync, resolveCachePaths } from './core/cache.js';
import { execGit, tryCommitAllLooseSync, tryRefreshWorktreeIndexStatCacheSync, tryResolveLooseHeadSync } from './core/git.js';
import { buildBaselineSnapshot } from './core/ratchet.js';
import { withAmbientEnv } from './core/signing-env.js';
import { computeWorktreeId } from './core/stack-detector.js';
import { runTsJsPolicyAudit } from './runners/ts-js.js';
import type { RatchetedCheckResult } from './types.js';

const svegaRoot = fileURLToPath(new URL('..', import.meta.url));
let shortTmpDir: string | undefined;
function getShortTmpDir(): string {
  if (shortTmpDir === undefined) {
    try {
      shortTmpDir = realpathSync('/tmp');
    } catch {
      shortTmpDir = realpathSync(tmpdir());
    }
  }
  return shortTmpDir;
}

export function snapshotWorktree(dir: string): string {
  return readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.name !== '.git')
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((entry) => {
      const full = join(dir, entry.name);
      return entry.isDirectory() ? `${entry.name}/${snapshotWorktree(full)}` : `${entry.name}:${readFileSync(full).toString('base64')}`;
    })
    .join('\n');
}

export const spec = 'test/café app/already.e2e-spec.ts';
export const nonNull = 'ts/no-non-null-assertion';

export const render = (opener: string, closer: string) => [
  'export function render(input?: string) {', opener, '  input!.trim();', closer,
  "  const text = input ?? '';", '  text.trim();', '  input!.trim();', '}',
];

export const without = (lines: readonly string[], ...removed: readonly number[]) =>
  `${lines.filter((_, index) => !removed.includes(index + 1)).join('\n')}\n`;

export const variants = [
  { name: 'block comment', source: render('  /*', '  */') },
  { name: 'template text', source: render('  `', '  `;') },
];

export const unreadable = Buffer.from('// caf\xe9\nexport const old = (x?: number) => x!;\n', 'latin1');

interface CachedUncommentTemplate {
  readonly repoDir: string;
  readonly base: string;
  baselineJson?: string;
}

const templateCache = new Map<string, CachedUncommentTemplate>();
process.once('exit', () => {
  for (const item of templateCache.values()) {
    try { rmSync(item.repoDir, { recursive: true, force: true }); } catch {}
  }
});

function getOrCreateTemplate(source: string | Buffer): CachedUncommentTemplate {
  const key = createHash('sha256').update(typeof source === 'string' ? Buffer.from(source, 'utf8') : source).digest('hex');
  const cached = templateCache.get(key);
  if (cached !== undefined) return cached;
  const tplRoot = mkdtempSync(join(getShortTmpDir(), 'sut-'));
  const repoDir = join(tplRoot, 'repo');
  initEmptyMainGitRepo(repoDir);
  const set = (file: string, content: string | Buffer) => {
    mkdirSync(dirname(join(repoDir, file)), { recursive: true });
    writeFileSync(join(repoDir, file), content);
  };
  set('package.json', '{"name":"test-app","dependencies":{"@nestjs/core":"1.0.0"}}');
  set('tsconfig.json', '{"compilerOptions":{"lib":["es5"],"types":[]}}\n');
  set('src/main.ts', 'export const ok = 1;\n');
  set(spec, source);
  const prevNoSys = process.env.GIT_CONFIG_NOSYSTEM;
  const prevGlobal = process.env.GIT_CONFIG_GLOBAL;
  process.env.GIT_CONFIG_NOSYSTEM = '1';
  process.env.GIT_CONFIG_GLOBAL = '/dev/null';
  let committed: string | undefined;
  try {
    committed = tryCommitAllLooseSync(repoDir, { message: 'base' });
  } finally {
    if (prevNoSys === undefined) delete process.env.GIT_CONFIG_NOSYSTEM;
    else process.env.GIT_CONFIG_NOSYSTEM = prevNoSys;
    if (prevGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL;
    else process.env.GIT_CONFIG_GLOBAL = prevGlobal;
  }
  if (committed === undefined) {
    execFileSync('git', ['add', '.'], { cwd: repoDir });
    execFileSync('git', ['commit', '-qm', 'base'], { cwd: repoDir });
  }
  const base = committed ?? tryResolveLooseHeadSync(repoDir) ?? '';
  const entry: CachedUncommentTemplate = { repoDir, base };
  templateCache.set(key, entry);
  return entry;
}

export async function fixture(t: TestContext, source: string | Buffer, baseline: boolean) {
  const root = mkdtempSync(join(getShortTmpDir(), 'spu-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cwd = join(root, 'repo');
  const home = join(root, 'home');
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: home,
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_CACHE_HOME: join(home, '.cache'),
    SVEGA_CACHE_DIR: join(root, 'cache'),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_ATTR_NOSYSTEM: '1',
  };
  mkdirSync(home);
  const tpl = getOrCreateTemplate(source);
  copyTemplateDirSync(tpl.repoDir, cwd);
  tryRefreshWorktreeIndexStatCacheSync(cwd);
  const base = tpl.base || (await execGit(cwd, ['rev-parse', 'HEAD'])).trim();
  let expectedSnapshot: string | undefined;
  const knownFiles = new Map<string, Buffer>([
    ['package.json', Buffer.from('{"name":"test-app","dependencies":{"@nestjs/core":"1.0.0"}}')],
    ['tsconfig.json', Buffer.from('{"compilerOptions":{"lib":["es5"],"types":[]}}\n')],
    ['src/main.ts', Buffer.from('export const ok = 1;\n')],
    [spec, typeof source === 'string' ? Buffer.from(source, 'utf8') : source],
  ]);
  const buildExpectedSnapshot = (): string => {
    interface MemNode { readonly files: Map<string, Buffer>; readonly dirs: Map<string, MemNode> }
    const memRoot: MemNode = { files: new Map(), dirs: new Map() };
    for (const [rel, buf] of knownFiles) {
      const parts = rel.split('/');
      let cur = memRoot;
      for (let i = 0; i < parts.length - 1; i++) {
        const seg = parts[i] ?? '';
        let next = cur.dirs.get(seg);
        if (next === undefined) { next = { files: new Map(), dirs: new Map() }; cur.dirs.set(seg, next); }
        cur = next;
      }
      cur.files.set(parts[parts.length - 1] ?? '', buf);
    }
    const fmt = (node: MemNode): string => {
      const names = [...node.dirs.keys(), ...node.files.keys()].sort((a, b) => a.localeCompare(b));
      return names.map((n) => {
        const sub = node.dirs.get(n);
        return sub !== undefined ? `${n}/${fmt(sub)}` : `${n}:${(node.files.get(n) ?? Buffer.alloc(0)).toString('base64')}`;
      }).join('\n');
    };
    return fmt(memRoot);
  };
  const set = (file: string, content: string | Buffer) => {
    mkdirSync(dirname(join(cwd, file)), { recursive: true });
    writeFileSync(join(cwd, file), content);
    knownFiles.set(file, typeof content === 'string' ? Buffer.from(content, 'utf8') : content);
    expectedSnapshot = undefined;
  };
  const invoke = (...args: string[]) => runCliInProcess([...args, '--cwd', cwd, '--home', home, '--json'], { cwd, env });
  if (baseline) {
    if (tpl.baselineJson === undefined) {
      const tplWorktreeId = computeWorktreeId(tpl.repoDir);
      const scope = { baseRef: 'HEAD', baseSha: base, changedFiles: [], changedLines: new Map() };
      const audit = await withAmbientEnv(env, () => runTsJsPolicyAudit({
        profile: {
          stack: 'nestjs',
          worktreeRoot: tpl.repoDir,
          worktreeId: tplWorktreeId,
          baseRef: 'HEAD',
          baseSha: base,
          scope,
          projectName: 'test-app',
          workspaceRoots: ['src'],
          policyPreset: 'standard',
        },
        cachePaths: resolveCachePaths('nestjs', tplWorktreeId, env),
        svegaRoot,
        env,
      }));
      assert.equal(audit.error, undefined, audit.error);
      tpl.baselineJson = `${JSON.stringify(buildBaselineSnapshot(audit.findings), null, 2)}\n`;
    }
    const baselinePath = join(resolveCachePaths('nestjs', computeWorktreeId(cwd), env).baselineDir, `${base}.json`);
    mkdirSync(dirname(baselinePath), { recursive: true });
    writeFileSync(baselinePath, tpl.baselineJson);
  }
  const run = async (command: string, ...args: string[]) => {
    expectedSnapshot ??= buildExpectedSnapshot();
    const result = await invoke(command, '--base', base, ...args);
    assert.equal(snapshotWorktree(cwd), expectedSnapshot);
    const report = JSON.parse(result.stdout) as { checks: RatchetedCheckResult[] };
    const policy = report.checks.find(({ tool }) => tool === 'policy');
    assert.ok(policy, result.stdout);
    return {
      code: result.code,
      mode: policy.mode,
      status: policy.status,
      suppressed: policy.suppressedBaselineCount,
      blocking: policy.blocking.map(({ ruleId, line, column }) => `${ruleId}:${line}:${column}`),
      error: policy.error,
    };
  };
  const strict = (...args: string[]) => run('check', '--preset', 'strict', ...args);
  return { set, run, strict };
}

export const blocked = (suppressed: number, ...blocking: readonly string[]) => ({
  code: 1, mode: 'diff-lines', status: 'fail', suppressed, blocking, error: undefined,
});
