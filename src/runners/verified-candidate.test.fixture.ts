import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import test from 'node:test';
import { copyTemplateDirSync, ensureDir, resolveCacheRoot } from '../core/cache.js';
import { tryCommitAllLooseSync, tryExecGitSyncInProcess } from '../core/git.js';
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

export interface Fixture {
  readonly options: VerifiedCandidateOptions;
  readonly parent: string;
  readonly root: string;
  readonly spawnLog: string;
  readonly feature: Feature;
  readonly driver: Driver;
  readonly commit: (branch: string, files: Readonly<Record<string, string>>) => Promise<string>;
}

export function git(cwd: string, ...args: string[]): string {
  const env = withoutReceiptSigningKeys(process.env);
  const fast = tryExecGitSyncInProcess(cwd, args, env);
  if (fast !== undefined) return fast.trim();
  return execFileSync('git', args, { cwd, encoding: 'utf8', env }).trim();
}

const parents: string[] = [];

test.after(async () => {
  await Promise.all(parents.map((parent) => rm(parent, { recursive: true, force: true })));
});

interface CachedRepoTemplate {
  readonly dir: string;
  readonly baseSha: string;
  readonly headSha: string;
}

let templateContainer: string | undefined;
let emptyRepoGitDir: string | undefined;
const repoTemplates = new Map<string, CachedRepoTemplate>();

function getEmptyRepoGitDir(containerDir: string): string {
  if (emptyRepoGitDir !== undefined) return emptyRepoGitDir;
  const skel = join(containerDir, 'empty-skel');
  if (['darwin', 'linux', 'win32'].includes(process.platform)) {
    const dotGit = join(skel, '.git');
    for (const sub of ['objects/info', 'objects/pack', 'refs/heads', 'refs/tags']) {
      mkdirSync(join(dotGit, sub), { recursive: true });
    }
    writeFileSync(join(dotGit, 'HEAD'), 'ref: refs/heads/main\n');
    const darwinLines = process.platform === 'darwin' ? '\tignorecase = true\n\tprecomposeunicode = true\n' : process.platform === 'win32' ? '\tignorecase = true\n' : '';
    writeFileSync(
      join(dotGit, 'config'),
      `[core]\n\trepositoryformatversion = 0\n\tfilemode = true\n\tbare = false\n\tlogallrefupdates = true\n${darwinLines}[user]\n\temail = test@example.com\n\tname = Test\n`,
    );
    emptyRepoGitDir = dotGit;
    return emptyRepoGitDir;
  }
  git(containerDir, 'init', '-q', '--template=', '-b', 'main', skel);
  git(skel, 'config', 'user.email', 'test@example.com');
  git(skel, 'config', 'user.name', 'Test');
  emptyRepoGitDir = join(skel, '.git');
  return emptyRepoGitDir;
}

function tryBuildRepoTemplateFast(
  containerDir: string,
  tplRepo: string,
  headFiles: Readonly<Record<string, string>>,
): CachedRepoTemplate | undefined {
  mkdirSync(tplRepo, { recursive: true });
  copyTemplateDirSync(getEmptyRepoGitDir(containerDir), join(tplRepo, '.git'));
  mkdirSync(join(tplRepo, 'src'), { recursive: true });
  writeFileSync(join(tplRepo, 'src', 'app.txt'), 'broken\n');
  writeFileSync(join(tplRepo, 'README.md'), 'readme\n');
  const baseSha = tryCommitAllLooseSync(tplRepo, {
    message: 'change',
    authorName: 'Test',
    authorEmail: 'test@example.com',
  });
  if (baseSha === undefined) return undefined;
  const baseIndex = readFileSync(join(tplRepo, '.git', 'index'));
  mkdirSync(join(tplRepo, '.git', 'refs', 'heads'), { recursive: true });
  writeFileSync(join(tplRepo, '.git', 'refs', 'heads', 'reviewed-topic'), `${baseSha}\n`);
  writeFileSync(join(tplRepo, '.git', 'HEAD'), 'ref: refs/heads/reviewed-topic\n');
  for (const [path, content] of Object.entries(headFiles)) {
    mkdirSync(dirname(join(tplRepo, path)), { recursive: true });
    writeFileSync(join(tplRepo, path), content);
  }
  const headSha = tryCommitAllLooseSync(tplRepo, {
    message: 'change',
    authorName: 'Test',
    authorEmail: 'test@example.com',
  });
  if (headSha === undefined) return undefined;
  for (const path of Object.keys(headFiles)) {
    if (path !== 'src/app.txt' && path !== 'README.md') {
      const fullPath = join(tplRepo, path);
      rmSync(fullPath, { recursive: true, force: true });
      let parentDir = dirname(fullPath);
      while (parentDir !== tplRepo && parentDir.startsWith(`${tplRepo}/`)) {
        try {
          rmdirSync(parentDir);
        } catch {
          break;
        }
        parentDir = dirname(parentDir);
      }
    }
  }
  writeFileSync(join(tplRepo, 'src', 'app.txt'), 'broken\n');
  writeFileSync(join(tplRepo, 'README.md'), 'readme\n');
  writeFileSync(join(tplRepo, '.git', 'index'), baseIndex);
  writeFileSync(join(tplRepo, '.git', 'HEAD'), 'ref: refs/heads/main\n');
  return { dir: tplRepo, baseSha, headSha };
}

function getRepoTemplate(headFiles: Readonly<Record<string, string>>): CachedRepoTemplate | undefined {
  const key = JSON.stringify(Object.entries(headFiles).sort(([a], [b]) => a.localeCompare(b)));
  const hit = repoTemplates.get(key);
  if (hit !== undefined) return hit;
  if (repoTemplates.size >= 16) return undefined;
  if (templateContainer === undefined) {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'svega-vc-tpl-')));
    templateContainer = dir;
    process.once('exit', () => {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {}
    });
  }
  const tplRepo = join(templateContainer, `repo-${repoTemplates.size}`);
  const fastCreated = tryBuildRepoTemplateFast(templateContainer, tplRepo, headFiles);
  if (fastCreated !== undefined) {
    repoTemplates.set(key, fastCreated);
    return fastCreated;
  }
  rmSync(tplRepo, { recursive: true, force: true });
  git(templateContainer, 'init', '-q', '--template=', '-b', 'main', tplRepo);
  git(tplRepo, 'config', 'user.email', 'test@example.com');
  git(tplRepo, 'config', 'user.name', 'Test');
  const writeAndCommitSync = (branch: string, files: Readonly<Record<string, string>>): string => {
    if (git(tplRepo, 'branch', '--show-current') !== branch) git(tplRepo, 'checkout', '-q', branch);
    for (const [path, content] of Object.entries(files)) {
      mkdirSync(dirname(join(tplRepo, path)), { recursive: true });
      writeFileSync(join(tplRepo, path), content);
    }
    git(tplRepo, 'add', '.');
    git(tplRepo, 'commit', '-q', '-m', 'change');
    return git(tplRepo, 'rev-parse', 'HEAD');
  };
  const baseSha = writeAndCommitSync('main', { 'src/app.txt': 'broken\n', 'README.md': 'readme\n' });
  git(tplRepo, 'branch', 'reviewed-topic');
  const headSha = writeAndCommitSync('reviewed-topic', headFiles);
  git(tplRepo, 'checkout', '-q', 'main');
  const created = { dir: tplRepo, baseSha, headSha };
  repoTemplates.set(key, created);
  return created;
}

let sharedDriverShimPath: string | undefined;

function getSharedDriverShim(): string {
  if (sharedDriverShimPath !== undefined) return sharedDriverShimPath;
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'svega-vc-driver-')));
  process.once('exit', () => {
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
  });
  const shim = join(dir, 'driver.sh');
  writeFileSync(shim, `#!/bin/sh
set -eu
PATH="/usr/bin:/bin:\${PATH-}"
script_mjs="\${0%/*}/driver.mjs"
if grep -q 'label:' "$script_mjs" 2>/dev/null; then
  exec '${process.execPath}' "$script_mjs" "$@"
fi
log="$1"
state="$(tr -d '\\r\\n ' < "$SVEGA_REPO_ROOT/src/app.txt")"
STATE_VAL="$state" awk '
function esc(s) {
  gsub(/\\\\/, "\\\\\\\\", s)
  gsub(/"/, "\\\\\\"", s)
  gsub(/\\r/, "\\\\r", s)
  gsub(/\\n/, "\\\\n", s)
  gsub(/\\t/, "\\\\t", s)
  return "\\"" s "\\""
}
BEGIN {
  printf "{\\"state\\":%s,\\"env\\":{", esc(ENVIRON["STATE_VAL"])
  sep = ""
  for (k in ENVIRON) {
    if (k == "STATE_VAL") continue
    printf "%s%s:%s", sep, esc(k), esc(ENVIRON[k])
    sep = ","
  }
  printf "}}\\n"
}' >> "$log"
printf 'screen: %s' "$state" > "$SVEGA_EVIDENCE_DIR/screen.txt"
printf '{"state":"%s","extra":true}' "$state" > "$SVEGA_OBSERVED_JSON"
[ "$state" != broken ]
`, { mode: 0o755 });
  sharedDriverShimPath = shim;
  return shim;
}

export async function fixture(headFiles: Readonly<Record<string, string>> = { 'src/app.txt': 'fixed\n' }): Promise<Fixture> {
  const cacheRoot = resolveCacheRoot();
  await ensureDir(cacheRoot);
  const parent = await mkdtemp(join(await realpath(cacheRoot), 'svega-verified-candidate-'));
  parents.push(parent);
  const root = join(parent, 'repo');
  const script = join(parent, 'driver.mjs');
  const shellScript = join(parent, 'driver.sh');
  const spawnLog = join(parent, 'spawns.log');
  await writeFile(script, driverScript);
  if (process.platform !== 'win32') {
    symlinkSync(getSharedDriverShim(), shellScript);
  }
  const currentBranch = (): string | undefined => {
    try {
      const headText = readFileSync(join(root, '.git', 'HEAD'), 'utf8').replace(/\r?\n$/, '');
      return headText.startsWith('ref: refs/heads/') ? headText.slice('ref: refs/heads/'.length) : undefined;
    } catch {
      return undefined;
    }
  };
  const commit = async (branch: string, files: Readonly<Record<string, string>>): Promise<string> => {
    if ((currentBranch() ?? git(root, 'branch', '--show-current')) !== branch) git(root, 'checkout', '-q', branch);
    for (const [path, content] of Object.entries(files)) {
      await mkdir(dirname(join(root, path)), { recursive: true });
      await writeFile(join(root, path), content);
    }
    const fast = tryCommitAllLooseSync(root, { message: 'change' });
    if (fast !== undefined) return fast;
    git(root, 'add', '.');
    git(root, 'commit', '-q', '-m', 'change');
    return git(root, 'rev-parse', 'HEAD');
  };
  const tpl = getRepoTemplate(headFiles);
  let baseSha: string;
  let headSha: string;
  if (tpl !== undefined) {
    copyTemplateDirSync(tpl.dir, root);
    baseSha = tpl.baseSha;
    headSha = tpl.headSha;
  } else {
    git(parent, 'init', '-q', '--template=', '-b', 'main', root);
    git(root, 'config', 'user.email', 'test@example.com');
    git(root, 'config', 'user.name', 'Test');
    baseSha = await commit('main', { 'src/app.txt': 'broken\n', 'README.md': 'readme\n' });
    git(root, 'branch', 'reviewed-topic');
    headSha = await commit('reviewed-topic', headFiles);
    git(root, 'checkout', '-q', 'main');
  }
  const feature: Feature = {
    id: 'app', coveredFiles: ['src'], driverId: 'cli', scenario: 'app starts', required: true, origin: trusted,
  };
  const driver: Driver = {
    id: 'cli', kind: 'cli',
    exercise: process.platform !== 'win32'
      ? `${JSON.stringify(shellScript)} ${JSON.stringify(spawnLog)}`
      : `${JSON.stringify(process.execPath)} ${JSON.stringify(script)} ${JSON.stringify(spawnLog)}`,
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
