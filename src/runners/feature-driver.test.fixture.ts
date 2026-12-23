import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { availableParallelism, tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { copyTemplateDirSync, ensureDir, resolveCacheRoot } from '../core/cache.js';
import { tryExecGitSyncInProcess } from '../core/git.js';
import type { VerifyDriverSpec } from '../types.js';
import type { FeatureDriverOptions } from './feature-driver.js';
import type { ReadinessClock } from './feature-ready.js';

const script = fileURLToPath(new URL('../../scripts/verification/feature-driver-fixture.mjs', import.meta.url));

function quote(value: string): string {
  if (process.platform === 'win32') return `"${value.replaceAll('"', '""')}"`;
  return `'${value.replaceAll("'", "'\\''")}'`;
}

export const fastTeardownCommand: string = process.platform === 'win32'
  ? `${quote(process.execPath)} ${quote(script)} teardown`
  : 'test -n "$SVEGA_PORT" && curl -fsS "http://127.0.0.1:$SVEGA_PORT/shutdown" >/dev/null';

const READINESS_POLL_CAP_MS = availableParallelism() >= 8 ? 50 : 100;

export const fastReadinessClock: ReadinessClock = {
  now: () => performance.now(),
  sleep: (ms) => delay(Math.min(ms, READINESS_POLL_CAP_MS)),
};

export function fixtureCommand(mode: 'serve' | 'probe' | 'web' | 'api' | 'cli' | 'teardown'): string {
  if (process.platform !== 'win32' && mode !== 'serve' && mode !== 'teardown') {
    if (mode === 'cli') {
      return 'test -n "$SVEGA_DB_PATH" && test -n "$SVEGA_PORT" && test -n "$SVEGA_EVIDENCE_DIR" && mkdir -p "$SVEGA_EVIDENCE_DIR" && printf "42\\n" > "$SVEGA_DB_PATH" && printf \'{"db":"%s","port":"%s"}\' "$SVEGA_DB_PATH" "$SVEGA_PORT" > "$SVEGA_EVIDENCE_DIR/env.json" && printf \'{"answer":"42"}\' > "$SVEGA_EVIDENCE_DIR/observed.json"';
    }
    if (mode === 'probe') {
      return 'test -n "$SVEGA_PORT" && curl -fsS "http://127.0.0.1:$SVEGA_PORT/health" >/dev/null';
    }
    if (mode === 'api') {
      return 'test -n "$SVEGA_PORT" && test -n "$SVEGA_EVIDENCE_DIR" && mkdir -p "$SVEGA_EVIDENCE_DIR" && curl -fsS "http://127.0.0.1:$SVEGA_PORT/api/total" > "$SVEGA_EVIDENCE_DIR/api.json" && cp "$SVEGA_EVIDENCE_DIR/api.json" "$SVEGA_EVIDENCE_DIR/observed.json"';
    }
    if (mode === 'web') {
      return 'test -n "$SVEGA_PORT" && test -n "$SVEGA_EVIDENCE_DIR" && mkdir -p "$SVEGA_EVIDENCE_DIR" && html="$(curl -fsS "http://127.0.0.1:$SVEGA_PORT/")" && printf "%s" "$html" > "$SVEGA_EVIDENCE_DIR/page.html" && title="$(printf "%s" "$html" | sed -n "s/.*<title>\\([^<]*\\)<\\/title>.*/\\1/p")" && st="$(printf "%s" "$html" | sed -n "s/.*<h1 id=\\"status\\">\\([^<]*\\)<\\/h1>.*/\\1/p")" && printf \'{"title":"%s","status":"%s"}\' "$title" "$st" > "$SVEGA_EVIDENCE_DIR/observed.json"';
    }
  }
  return `${quote(process.execPath)} ${quote(script)} ${mode}`;
}

interface CachedDriverRepoTemplate {
  readonly repoDir: string;
  readonly baseSha: string;
  readonly headSha: string;
}

let cachedDriverTemplate: CachedDriverRepoTemplate | undefined;
let cachedRetryTemplate: CachedDriverRepoTemplate | undefined;

function buildTemplateRepo(mutateHead: (repoDir: string, originalPath: string) => void): CachedDriverRepoTemplate {
  const tplRoot = realpathSync(mkdtempSync(join(tmpdir(), 'svega-fdriver-tpl-')));
  process.once('exit', () => {
    try {
      rmSync(tplRoot, { recursive: true, force: true });
    } catch {}
  });
  const repoDir = join(tplRoot, 'repo');
  const gitEnv: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_ATTR_NOSYSTEM: '1',
  };
  const git = (...a: string[]) => (tryExecGitSyncInProcess(repoDir, a, gitEnv) ?? execFileSync('git', a, { cwd: repoDir, env: gitEnv, encoding: 'utf8' })).trim();
  if (tryExecGitSyncInProcess(tplRoot, ['init', '--template=', '-qb', 'main', repoDir], gitEnv) === undefined) {
    execFileSync('git', ['init', '--template=', '-qb', 'main', repoDir], { env: gitEnv });
  }
  const commit = (message: string): string => {
    git('add', '--all');
    git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', message);
    return git('rev-parse', 'HEAD');
  };
  const original = join(repoDir, 'src', 'old', 'pay.ts');
  mkdirSync(join(repoDir, 'src', 'old'), { recursive: true });
  writeFileSync(original, 'export const pay = "capture the payment line";\nexport const retry = 3;\n');
  writeFileSync(join(repoDir, 'README.md'), 'readme\n');
  const baseSha = commit('base');
  mutateHead(repoDir, original);
  const headSha = commit('head');
  return { repoDir, baseSha, headSha };
}

function ensureDriverTemplate(): CachedDriverRepoTemplate {
  cachedDriverTemplate ??= buildTemplateRepo((repoDir, original) => {
    mkdirSync(join(repoDir, 'src', 'new'));
    renameSync(original, join(repoDir, 'src', 'new', 'pay.ts'));
    writeFileSync(join(repoDir, 'README.md'), 'readme changed\n');
  });
  return cachedDriverTemplate;
}

export function ensureRetryDriverTemplate(): CachedDriverRepoTemplate {
  cachedRetryTemplate ??= buildTemplateRepo((_repoDir, original) => {
    writeFileSync(original, 'export const retry = 5;\n');
  });
  return cachedRetryTemplate;
}

export async function featureDriverFixture(
  t: TestContext,
  options?: { readonly retryTemplate?: boolean },
): Promise<FeatureDriverOptions> {
  const cache = resolveCacheRoot();
  await ensureDir(cache);
  const root = await mkdtemp(join(await realpath(cache), 'feature driver-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const repoRoot = join(root, 'target repo');
  const tpl = options?.retryTemplate === true ? ensureRetryDriverTemplate() : ensureDriverTemplate();
  copyTemplateDirSync(tpl.repoDir, repoRoot);
  const { baseSha, headSha } = tpl;

  const web: VerifyDriverSpec = {
    id: 'web', kind: 'web', start: fixtureCommand('serve'), diagnose: fixtureCommand('probe'),
    exercise: fixtureCommand('web'), teardown: fastTeardownCommand, evidenceGlob: ['page.html'], timeoutMs: 10_000,
  };
  return {
    repoRoot, cacheRoot: join(root, 'run cache'), baseSha, headSha,
    featureMap: [
      { id: 'pay-web', coveredFiles: ['src/old'], driverId: 'web', scenario: 'checkout page shows paid', required: true },
      { id: 'pay-api', coveredFiles: ['src/new/pay.ts'], driverId: 'api', scenario: 'total is 42' },
      { id: 'pay-cli', coveredFiles: ['src/old/pay.ts'], driverId: 'cli', scenario: 'cli computes answer' },
      { id: 'unrelated', coveredFiles: ['docs'], driverId: 'cli' },
    ],
    drivers: [
      web,
      { ...web, id: 'api', kind: 'api', exercise: fixtureCommand('api'), evidenceGlob: ['api.json'] },
      { id: 'cli', kind: 'cli', exercise: fixtureCommand('cli'), evidenceGlob: ['env.json'], timeoutMs: 10_000 },
    ],
    authorization: { trust: 'trusted', approvedDriverIds: ['web', 'api', 'cli'] },
    expected: {
      'pay-web': '{"status":"paid","title":"Fixture Checkout"}',
      'pay-api': '{"currency":"USD","total":42}',
      'pay-cli': '{"answer":"42"}',
      unrelated: '{"answer":"42"}',
    },
  };
}
