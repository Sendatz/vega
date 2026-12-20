import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import type test from 'node:test';
import { tryCommitAllLooseSync } from './core/git.js';
import { defaultWorkStorePath } from './core/work.js';
import { makeFixture, type RepoFixture } from './work-cli.test.fixture.js';

export type GhBehavior = 'batch' | 'fail' | 'change' | 'unreachable' | 'mismatched' | 'partial'
  | 'logged-out' | 'no-remote' | 'non-github' | 'repo-partial' | 'repo-malformed' | 'malformed' | 'hanging';

export const DISCOVERY_FAILURES: readonly string[] = ['absent', 'unreachable', 'logged-out', 'no-remote', 'non-github'];

let sharedObsPoolShimDir: string | undefined;
const sharedObsPoolShims = new Map<GhBehavior, string>();

function makeFastShellGh(behavior: GhBehavior): string | undefined {
  if (behavior === 'unreachable') {
    return '#!/bin/sh\nprintf "error connecting to api.github.com\\ncheck your internet connection or https://githubstatus.com\\n" >&2\nexit 1\n';
  }
  if (behavior === 'logged-out') {
    return '#!/bin/sh\nif [ "$1" = "repo" ] && [ "$2" = "view" ]; then printf "To get started with GitHub CLI, please run:  gh auth login\\n" >&2; exit 4; fi\nexit 1\n';
  }
  if (behavior === 'no-remote') {
    return '#!/bin/sh\nif [ "$1" = "repo" ] && [ "$2" = "view" ]; then printf "no git remotes found\\n" >&2; exit 1; fi\nexit 1\n';
  }
  if (behavior === 'non-github') {
    return '#!/bin/sh\nif [ "$1" = "repo" ] && [ "$2" = "view" ]; then printf "none of the git remotes configured for this repository point to a known GitHub host\\n" >&2; exit 1; fi\nexit 1\n';
  }
  if (behavior === 'repo-partial') {
    return '#!/bin/sh\nif [ "$1" = "repo" ] && [ "$2" = "view" ]; then printf "{\\"nameWithOwner\\":"; printf "HTTP 502\\n" >&2; exit 1; fi\nexit 1\n';
  }
  if (behavior === 'repo-malformed') {
    return '#!/bin/sh\nif [ "$1" = "repo" ] && [ "$2" = "view" ]; then printf "not json"; exit 0; fi\nexit 1\n';
  }
  if (behavior === 'fail') {
    return '#!/bin/sh\nif [ "$1" = "repo" ] && [ "$2" = "view" ]; then printf "{\\"nameWithOwner\\":\\"org/repo\\",\\"url\\":\\"https://github.com/org/repo\\"}"; exit 0; fi\nif [ "$1" = "api" ] && [ "$2" = "graphql" ]; then printf "offline" >&2; exit 1; fi\nexit 1\n';
  }
  if (behavior === 'partial') {
    return '#!/bin/sh\nif [ "$1" = "repo" ] && [ "$2" = "view" ]; then printf "{\\"nameWithOwner\\":\\"org/repo\\",\\"url\\":\\"https://github.com/org/repo\\"}"; exit 0; fi\nif [ "$1" = "api" ] && [ "$2" = "graphql" ]; then printf "error connecting to api.github.com\\ncheck your internet connection or https://githubstatus.com\\n" >&2; exit 1; fi\nexit 1\n';
  }
  if (behavior === 'malformed') {
    return '#!/bin/sh\nif [ "$1" = "repo" ] && [ "$2" = "view" ]; then printf "{\\"nameWithOwner\\":\\"org/repo\\",\\"url\\":\\"https://github.com/org/repo\\"}"; exit 0; fi\nif [ "$1" = "api" ] && [ "$2" = "graphql" ]; then printf "not json"; exit 0; fi\nexit 1\n';
  }
  if (behavior === 'hanging') {
    return '#!/bin/sh\nexit 1\n';
  }
  if (behavior === 'batch' || behavior === 'mismatched') {
    const head = 'a'.repeat(40);
    return `#!/bin/sh
PATH="/usr/bin:/bin:\${PATH-}"
if [ "\${1-}" = "repo" ] && [ "\${2-}" = "view" ]; then
  printf '{"nameWithOwner":"org/repo","url":"https://github.com/org/repo"}'
  exit 0
fi
if [ "\${1-}" = "api" ] && [ "\${2-}" = "graphql" ]; then
  printf '{"data":{"repository":{"nameWithOwner":"org/repo"'
  idx=0
  for arg in "$@"; do
    case "$arg" in
      b[0-9]*=*)
        br="\${arg#*=}"
        if [ '${behavior}' = mismatched ] && [ "$br" = 'svega/task-1' ]; then
          printf ',"q%d":{"nodes":[{"number":5,"state":"MERGED","headRefOid":"${head}","headRefName":"%s","mergedAt":"2026-01-01T00:00:00Z","mergeCommit":{"oid":"${head}"},"isCrossRepository":false,"baseRepository":{"nameWithOwner":"org/repo"},"commits":{"nodes":[{"commit":{"oid":"${head}","statusCheckRollup":null}}]}}],"pageInfo":{"hasNextPage":false}}' "$idx" "$br"
        else
          printf ',"q%d":{"nodes":[],"pageInfo":{"hasNextPage":false}}' "$idx"
        fi
        idx=$((idx + 1))
        ;;
    esac
  done
  printf '}}}'
  exit 0
fi
exit 1
`;
  }
  return undefined;
}

function getOrCreateSharedObsPoolShim(behavior: GhBehavior, source: string): string {
  const existing = sharedObsPoolShims.get(behavior);
  if (existing !== undefined) return existing;
  if (sharedObsPoolShimDir === undefined) {
    const dir = mkdtempSync(join(tmpdir(), 'svega-obs-pool-gh-'));
    sharedObsPoolShimDir = dir;
    process.once('exit', () => {
      try { rmSync(dir, { recursive: true, force: true }); } catch {}
    });
  }
  const shim = join(sharedObsPoolShimDir, `gh-${behavior}`);
  writeFileSync(shim, source, { mode: 0o755 });
  sharedObsPoolShims.set(behavior, shim);
  return shim;
}

function makeGh(root: string, storePath: string, behavior: GhBehavior): string {
  const bin = join(root, `fake-gh-${behavior}`);
  mkdirSync(bin, { recursive: true });
  const path = join(bin, 'gh');
  const shellSource = makeFastShellGh(behavior);
  if (shellSource !== undefined) {
    rmSync(path, { force: true });
    symlinkSync(getOrCreateSharedObsPoolShim(behavior, shellSource), path);
    return bin;
  }
  writeFileSync(join(bin, 'store-path'), `${storePath}\n`);
  const wrapper = '#!/bin/sh\nSVEGA_GH_BIN=1 # Changed during observation\nexit 1\n';
  rmSync(path, { force: true });
  symlinkSync(getOrCreateSharedObsPoolShim('change', wrapper), path);
  return bin;
}

export function environment(fx: RepoFixture, behavior: GhBehavior): NodeJS.ProcessEnv {
  const bin = makeGh(fx.root, defaultWorkStorePath(fx.stateDir()), behavior);
  return { ...fx.env, PATH: `${bin}${delimiter}${fx.env.PATH ?? ''}` };
}

export async function makeMergedObsPoolFixture(t: test.TestContext): Promise<RepoFixture> {
  const fx = makeFixture(t, { 'search.js': 'export const empty = null;\n' });
  assert.equal((await fx.run(['task', 'add', 'First task', '--change', '--owner', 'ana'])).code, 0);
  assert.equal((await fx.run(['task', 'add', 'Second task', '--change', '--owner', 'ana'])).code, 0);
  const reproArgs = process.platform !== 'win32'
    ? ['/bin/sh', '-c', 'PATH=/usr/bin:/bin; grep -Eq "^export const empty = (null|\\[\\]);$" search.js && printf "TAP version 13\\n# Subtest: loads\\nok 1 - loads\\n  ---\\n  duration_ms: 0.1\\n  type: \x27test\x27\\n  ...\\n1..1\\n# tests 1\\n# suites 0\\n# pass 1\\n# fail 0\\n# cancelled 0\\n# skipped 0\\n# todo 0\\n"']
    : [process.execPath, '-e', "require('node:test')('loads', async () => { await import('./search.js'); });"];
  const reproduced = await fx.run(['task', 'reproduce', 'task-1', '--accept-passing-base', '--', ...reproArgs]);
  assert.equal(reproduced.code, 0, reproduced.stderr);
  const storePath = defaultWorkStorePath(fx.stateDir());
  const added = JSON.parse(readFileSync(storePath, 'utf8')) as { readonly items: readonly { readonly binding: { readonly worktreeRoot: string } }[] };
  const worktree = added.items[0]?.binding.worktreeRoot ?? '';
  writeFileSync(join(worktree, 'search.js'), 'export const empty = [];\n');
  if (tryCommitAllLooseSync(worktree, { message: 'change' }) === undefined) {
    fx.git(worktree, 'commit', '-am', 'change');
  }
  assert.equal((await fx.run(['task', 'run-checks', 'task-1'])).code, 0);
  assert.equal((await fx.run(['task', 'record-review', 'task-1', '--pass', '--by', 'reviewer', '--evidence', 'ok'])).code, 0);
  fx.git(fx.repo, 'merge', '--ff-only', 'svega/task-1');
  return fx;
}

export async function assertLocalMergeBehavior(
  t: test.TestContext,
  gh: 'absent' | Exclude<GhBehavior, 'batch' | 'fail' | 'change' | 'hanging'>,
): Promise<void> {
  const merged = DISCOVERY_FAILURES.includes(gh);
  const fx = await makeMergedObsPoolFixture(t);
  const storePath = defaultWorkStorePath(fx.stateDir());
  const env = gh === 'absent' ? fx.env : environment(fx, gh);

  const next = await fx.run(['task', 'next', '--json'], { env });
  assert.equal(next.code, 0, next.stderr);
  const actions = JSON.parse(next.stdout) as readonly { readonly id: string; readonly actor: string; readonly action: string; readonly command?: string }[];
  assert.ok(actions.some(({ id }) => id === 'task-2'));
  assert.equal(actions.some(({ id }) => id === 'task-1'), !merged);
  assert.ok(actions.every(({ command }) => !/pr create|task merge/.test(command ?? '')));
  if (!merged) {
    const held = actions.find(({ id }) => id === 'task-1');
    assert.equal(held?.actor, 'none');
    assert.equal(held?.command, undefined);
    assert.match(held?.action ?? '', /unavailable.*retry/i);
  }

  const status = await fx.run(['task', 'status', '--json'], { env });
  assert.equal(status.code, 0, status.stderr);
  const value = JSON.parse(status.stdout) as { readonly remote: { readonly available: boolean } };
  assert.equal(value.remote.available, false);
  const stored = JSON.parse(readFileSync(storePath, 'utf8')) as { readonly items: readonly { readonly stage: string }[] };
  assert.equal(stored.items[0]?.stage, merged ? 'merged' : 'review-passed');
  assert.notEqual(stored.items[1]?.stage, 'merged');
}
