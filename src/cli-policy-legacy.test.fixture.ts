import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { TestContext } from 'node:test';
import { initCommittedGitRepo, initEmptyMainGitRepo, runCliInProcess } from './cli-test-runner.test.fixture.js';
import { linkHostTools } from './host-tools.test.fixture.js';
import { copyTemplateDirSync, resolveCachePaths } from './core/cache.js';
import { tryRefreshWorktreeIndexStatCacheSync } from './core/git.js';
import { tryExecFixtureGitSync as tryExecGitSyncInProcess } from './core/git-operations.test.fixture.js';
import { findingFingerprint } from './core/ratchet.js';
import { computeWorktreeId, detectStack } from './core/stack-detector.js';
import type { GateFinding, RatchetedCheckResult } from './types.js';

export const spec = 'test/café app/already.e2e-spec.ts';
export const sibling = 'test/other/already.e2e-spec.ts';
export const debtLines = Array.from({ length: 51 }, (_, index) => `export function f${index}(x?: number) { return x!; }\n`);
export const debt = debtLines.join('');
export const clean = 'export const ok = 1;\n';
export const added = 'export const added = (x?: number) => x!;\n';
export const addedColumn = added.indexOf('!;') + 1;
export const chain = 'export const s = previous\n  .get()!;\n';
export const wide = 'export const s = previous\n  .find(1)\n  .get()!;\n';
export const chainColumn = '  .get()'.length + 1;
export const crlf = (text: string) => text.replaceAll('\n', '\r\n');
export const bangColumn = (debtLines[0]?.indexOf('!;') ?? 0) + 1;

const debtFinding: GateFinding = {
  tool: 'policy', ruleId: 'ts/no-non-null-assertion', file: 'src/main.ts', line: 1, severity: 'error',
  message: 'Check for null or undefined before using this value.',
};

export type Git = (...args: string[]) => string;
export type SetFile = (file: string, content: string | Buffer) => void;

const policyRepoTemplates = new Map<string, { readonly dir: string; readonly base: string }>();
let sharedPolicyToolsBin: string | undefined;
function getPolicyToolsBin(): string {
  if (sharedPolicyToolsBin !== undefined) return sharedPolicyToolsBin;
  const dir = mkdtempSync(join(tmpdir(), 'svega-policy-tools-'));
  sharedPolicyToolsBin = linkHostTools(dir).PATH ?? dir;
  return sharedPolicyToolsBin;
}
process.on('exit', () => {
  if (sharedPolicyToolsBin !== undefined) {
    try { rmSync(sharedPolicyToolsBin, { recursive: true, force: true }); } catch {}
  }
  for (const tpl of policyRepoTemplates.values()) {
    try { rmSync(tpl.dir, { recursive: true, force: true }); } catch {}
  }
});

function getOrCreatePolicyRepoTemplate(specSource: string): { readonly dir: string; readonly base: string } {
  const existing = policyRepoTemplates.get(specSource);
  if (existing !== undefined) return existing;
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'svega-policy-tpl-')));
  initCommittedGitRepo(dir, {
    'package.json': '{"name":"test-app","dependencies":{"@nestjs/core":"1.0.0"}}',
    'src/main.ts': 'export const existing = (x?: number) => x!;\n',
    [spec]: specSource,
    [sibling]: clean,
  }, 'base');
  const base = readFileSync(join(dir, '.git', 'refs', 'heads', 'main'), 'utf8').trim();
  const created = { dir, base };
  policyRepoTemplates.set(specSource, created);
  return created;
}

function hashDircV2Entries(indexBuf: Buffer, hash: ReturnType<typeof createHash>): void {
  if (indexBuf.length < 32 || indexBuf.subarray(0, 4).toString('latin1') !== 'DIRC' || indexBuf.readUInt32BE(4) !== 2) {
    hash.update(indexBuf);
    return;
  }
  const trailerOffset = indexBuf.length - 20;
  const count = indexBuf.readUInt32BE(8);
  hash.update(`DIRC2:${count}\0`);
  let offset = 12;
  for (let i = 0; i < count && offset + 62 < trailerOffset; i++) {
    const mode = indexBuf.readUInt32BE(offset + 24);
    const flags = indexBuf.readUInt16BE(offset + 60);
    const nulPos = indexBuf.indexOf(0, offset + 62);
    if (nulPos < 0 || nulPos >= trailerOffset) break;
    hash.update(`E:${mode}:${flags}:`);
    hash.update(indexBuf.subarray(offset + 40, offset + 60));
    hash.update(':');
    hash.update(indexBuf.subarray(offset + 62, nulPos + 1));
    offset += ((nulPos - offset) + 8) & ~7;
  }
}

function snapshotWorktreeDigestSync(rootDir: string): string {
  const hash = createHash('sha256');
  const walk = (dir: string, relPrefix: string): void => {
    for (const name of readdirSync(dir).sort()) {
      const rel = relPrefix === '' ? name : `${relPrefix}/${name}`;
      if (rel === '.git/objects') continue;
      const full = join(dir, name);
      const st = lstatSync(full);
      if (st.isSymbolicLink()) {
        hash.update(`L:${rel}:${readlinkSync(full)}\0`);
      } else if (st.isDirectory()) {
        hash.update(`D:${rel}\0`);
        walk(full, rel);
      } else if (st.isFile()) {
        if (rel === '.git/index') {
          hash.update(`IDX:${rel}\0`);
          hashDircV2Entries(readFileSync(full), hash);
        } else {
          hash.update(`F:${rel}:${st.mode & 0o777}\0`);
          hash.update(readFileSync(full));
          hash.update('\0');
        }
      }
    }
  };
  walk(rootDir, '');
  return hash.digest('hex');
}

export async function fixture(t: TestContext, specSource: string | Buffer = debt, verifyBaselineRecord = false) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'svega-policy-legacy.noindex-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cwd = join(root, 'repo');
  const home = join(root, 'home');
  const env = {
    PATH: getPolicyToolsBin(), HOME: home,
    SVEGA_CACHE_DIR: join(root, 'cache'), XDG_CONFIG_HOME: join(root, 'config'),
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_ATTR_NOSYSTEM: '1',
  };
  mkdirSync(home);
  const git = (...args: string[]) => {
    const fullArgs = [
      '-c', 'user.name=Test', '-c', 'user.email=test@example.test', '-c', 'commit.gpgsign=false',
      '-c', 'core.hooksPath=/dev/null', ...args,
    ];
    const fast = tryExecGitSyncInProcess(cwd, fullArgs, env);
    if (fast !== undefined) return fast;
    return execFileSync('git', fullArgs, { cwd, encoding: 'utf8', stdio: 'pipe' });
  };
  const set = (file: string, content: string | Buffer) => {
    mkdirSync(dirname(join(cwd, file)), { recursive: true });
    writeFileSync(join(cwd, file), content);
  };
  let base: string;
  if (typeof specSource === 'string') {
    const tpl = getOrCreatePolicyRepoTemplate(specSource);
    copyTemplateDirSync(tpl.dir, cwd);
    if (!tryRefreshWorktreeIndexStatCacheSync(cwd)) {
      git('status', '--porcelain');
    }
    base = tpl.base;
  } else {
    initEmptyMainGitRepo(cwd);
    set('package.json', '{"name":"test-app","dependencies":{"@nestjs/core":"1.0.0"}}');
    set('src/main.ts', 'export const existing = (x?: number) => x!;\n');
    set(spec, specSource);
    set(sibling, clean);
    git('add', '.');
    git('commit', '-qm', 'base');
    base = git('rev-parse', 'HEAD').trim();
  }
  const invoke = (...args: string[]) =>
    runCliInProcess([...args, '--cwd', cwd, '--home', home, '--json'], { cwd, env, timeoutMs: 60_000 });
  const legacy = JSON.stringify({ version: 1, fingerprints: [findingFingerprint(debtFinding)] });
  let snapshot: string;
  if (verifyBaselineRecord) {
    const stack = await detectStack(cwd);
    const expected = join(resolveCachePaths(stack, computeWorktreeId(cwd), env).baselineDir, `${base}.json`);
    const recorded = await invoke('baseline', 'record', '--base', base);
    assert.equal(recorded.code, 0, recorded.stderr);
    snapshot = (JSON.parse(recorded.stdout) as { path: string }).path;
    assert.equal(snapshot, expected);
    writeFileSync(snapshot, legacy);
  } else {
    snapshot = join(resolveCachePaths('nestjs', computeWorktreeId(cwd), env).baselineDir, `${base}.json`);
    mkdirSync(dirname(snapshot), { recursive: true });
    writeFileSync(snapshot, legacy);
  }
  const run = async (command: string, ...args: string[]) => {
    const beforeState = snapshotWorktreeDigestSync(cwd);
    const result = await invoke(command, '--base', base, ...args);
    assert.equal(snapshotWorktreeDigestSync(cwd), beforeState);
    const report: { checks: RatchetedCheckResult[] } = JSON.parse(result.stdout);
    const policy = report.checks.find(({ tool }) => tool === 'policy');
    assert.ok(policy, result.stdout);
    return {
      code: result.code,
      suppressed: policy.suppressedBaselineCount,
      blocking: policy.blocking.map(({ file, line, column }) => `${file}:${line}:${column}`),
      error: policy.error,
    };
  };
  const check = (...args: string[]) => run('check', ...args);
  const path = (file: string) => join(cwd, file);
  const read = { path, text: (file: string) => readFileSync(path(file), 'utf8') };
  const checkOutCrlf = (file: string) => {
    if (process.platform === 'win32') {
      set(file, crlf(read.text(file)));
      assert.ok(tryRefreshWorktreeIndexStatCacheSync(cwd));
      return;
    }
    rmSync(path(file));
    git('checkout', '--', file);
  };
  return { set, check, checkOutCrlf, git, read, audit: () => run('nightly-audit'), snapshot, legacy };
}
