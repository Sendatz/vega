import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join, relative } from 'node:path';
import test, { describe } from 'node:test';
import { copyDirSync, resolveCacheRoot, resolveRepoStateDir } from './core/cache.js';
import { runCliInProcess } from './cli-test-runner.test.fixture.js';
import { defaultWorkStorePath } from './core/work.js';
import { envWithoutGh, makeFixture } from './work-cli.test.fixture.js';

type GhBehavior = 'batch' | 'fail' | 'change' | 'unreachable' | 'mismatched' | 'partial'
  | 'logged-out' | 'no-remote' | 'non-github' | 'repo-partial' | 'repo-malformed' | 'malformed' | 'hanging';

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
    return '#!/bin/sh\nPATH="/usr/bin:/bin:${PATH-}"\nif [ "$1" = "repo" ] && [ "$2" = "view" ]; then printf "{\\"nameWithOwner\\":\\"org/repo\\",\\"url\\":\\"https://github.com/org/repo\\"}"; exit 0; fi\nif [ "$1" = "api" ] && [ "$2" = "graphql" ]; then printf "1\\n" >> "${0%/*}/hang.log"; exec sleep 30; fi\nexit 1\n';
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
printf 'unexpected gh args: %s' "$*" >&2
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
  const nodeChangeShim = `#!/bin/sh
exec '${process.execPath}' -e '
const fs = require("node:fs");
const { join } = require("node:path");
const args = process.argv.slice(1);
const binDir = process.env.SVEGA_GH_BIN;
const storePath = fs.readFileSync(join(binDir, "store-path"), "utf8").trim();
const changedFlag = join(binDir, "changed.flag");
if (!fs.existsSync(changedFlag) && ((args[0] === "repo" && args[1] === "view") || (args[0] === "pr" && args[1] === "view"))) {
  const store = JSON.parse(fs.readFileSync(storePath, "utf8"));
  store.items[0].title = "Changed during observation";
  fs.writeFileSync(storePath, JSON.stringify(store, null, 2) + "\\n");
  fs.writeFileSync(changedFlag, "changed");
}
if (args[0] === "repo" && args[1] === "view") {
  process.stdout.write(JSON.stringify({ nameWithOwner: "org/repo", url: "https://github.com/org/repo" }));
  process.exit(0);
}
if (args[0] === "api" && args[1] === "graphql") {
  const branches = args.filter((a) => /^b[0-9]+=/.test(a));
  const repository = { nameWithOwner: "org/repo" };
  branches.forEach((_, i) => { repository["q" + i] = { nodes: [], pageInfo: { hasNextPage: false } }; });
  process.stdout.write(JSON.stringify({ data: { repository } }));
  process.exit(0);
}
process.exit(1);
' "$@"
`;
  const wrapper = `#!/bin/sh\nSVEGA_GH_BIN="\${0%/*}" ${nodeChangeShim.slice('#!/bin/sh\n'.length)}`;
  rmSync(path, { force: true });
  symlinkSync(getOrCreateSharedObsPoolShim('change', wrapper), path);
  return bin;
}

function environment(fx: ReturnType<typeof makeFixture>, behavior: GhBehavior): NodeJS.ProcessEnv {
  const bin = makeGh(fx.root, defaultWorkStorePath(fx.stateDir()), behavior);
  return { ...fx.env, PATH: `${bin}:${fx.env.PATH ?? ''}` };
}

describe('cli task observation pool', { concurrency: 6 }, () => {

test('task status and next use a successful grouped remote observation for multiple open tasks', async (t) => {
  const fx = makeFixture(t);
  assert.equal((await fx.run(['task', 'add', 'First task', '--change', '--owner', 'ana'])).code, 0);
  assert.equal((await fx.run(['task', 'add', 'Second task', '--change', '--owner', 'ana'])).code, 0);
  const env = environment(fx, 'batch');

  const status = await fx.run(['task', 'status', '--json'], { env });
  assert.equal(status.code, 0, status.stderr);
  const statusValue = JSON.parse(status.stdout) as { readonly observed: Readonly<Record<string, { readonly remote: { readonly available: boolean } }>>; readonly remote: { readonly available: boolean } };
  assert.equal(Object.keys(statusValue.observed).length, 2);
  assert.ok(Object.values(statusValue.observed).every(({ remote }) => remote.available));
  assert.equal(statusValue.remote.available, true);

  const next = await fx.run(['task', 'next', '--json'], { env });
  assert.equal(next.code, 0, next.stderr);
  const actions = JSON.parse(next.stdout) as readonly { readonly id: string; readonly actor: string; readonly action: string; readonly command?: string }[];
  assert.equal(actions.length, 2);
  assert.ok(actions.every(({ actor, action }) => actor !== 'none' && action.length > 0));
});

test('task next does not suggest merging when grouped remote observation fails', async (t) => {
  const fx = makeFixture(t);
  assert.equal((await fx.run(['task', 'add', 'First task', '--change', '--owner', 'ana'])).code, 0);
  assert.equal((await fx.run(['task', 'add', 'Second task', '--change', '--owner', 'ana'])).code, 0);

  const next = await fx.run(['task', 'next', '--json'], { env: environment(fx, 'fail') });
  assert.equal(next.code, 0, next.stderr);
  const actions = JSON.parse(next.stdout) as readonly { readonly actor: string; readonly action: string; readonly command?: string }[];
  assert.equal(actions.length, 2);
  assert.ok(actions.every(({ action, command }) => !/merge/i.test(action) && !/task merge/.test(command ?? '')));
});

test('task next holds an item changed while grouped observation is in flight', async (t) => {
  const fx = makeFixture(t);
  assert.equal((await fx.run(['task', 'add', 'First task', '--change', '--owner', 'ana'])).code, 0);
  assert.equal((await fx.run(['task', 'add', 'Second task', '--change', '--owner', 'ana'])).code, 0);

  const next = await fx.run(['task', 'next', '--json'], { env: environment(fx, 'change') });
  assert.equal(next.code, 0, next.stderr);
  const actions = JSON.parse(next.stdout) as readonly { readonly id: string; readonly title: string; readonly actor: string; readonly action: string; readonly command?: string }[];
  const changed = actions.find(({ title }) => title === 'Changed during observation');
  assert.equal(changed?.actor, 'none');
  assert.match(changed?.action ?? '', /changed during observation.*retry/i);
  assert.equal(changed?.command, undefined);
});

test('task status marks the remote summary unavailable when a task changes during observation', async (t) => {
  const fx = makeFixture(t);
  assert.equal((await fx.run(['task', 'add', 'First task', '--change', '--owner', 'ana'])).code, 0);
  assert.equal((await fx.run(['task', 'add', 'Second task', '--change', '--owner', 'ana'])).code, 0);

  const status = await fx.run(['task', 'status', '--json'], { env: environment(fx, 'change') });
  assert.equal(status.code, 0, status.stderr);
  const value = JSON.parse(status.stdout) as { readonly observed: Readonly<Record<string, unknown>>; readonly remote: { readonly available: boolean } };
  assert.equal(value.remote.available, false);
  assert.equal(Object.hasOwn(value.observed, 'task-1'), false);
});

test('target action retries when its task changes during observation', async (t) => {
  const fx = makeFixture(t);
  assert.equal((await fx.run(['task', 'add', 'First task', '--change', '--owner', 'ana'])).code, 0);
  const env = environment(fx, 'change');

  const check = await fx.run(['task', 'check-merge', 'task-1'], { env });
  assert.notEqual(check.code, 0);
  assert.match(check.stderr, /changed during observation.*retry|retry.*changed during observation/i);
  const store = JSON.parse(readFileSync(defaultWorkStorePath(fx.stateDir()), 'utf8')) as { readonly items: readonly { readonly title: string }[] };
  assert.equal(store.items[0]?.title, 'Changed during observation');
});

});

const DISCOVERY_FAILURES: readonly string[] = ['absent', 'unreachable', 'logged-out', 'no-remote', 'non-github'];

interface ObsPoolTemplate {
  readonly root: string;
  readonly relWorktrees: readonly string[];
}

let obsPoolTemplatePromise: Promise<ObsPoolTemplate> | undefined;
process.on('exit', () => {
  if (obsPoolTemplatePromise !== undefined) {
    void obsPoolTemplatePromise.then((tpl) => {
      try { rmSync(tpl.root, { recursive: true, force: true }); } catch {}
    }, () => undefined);
  }
});

function sha256PrefixObs(input: string, len: number): string {
  return createHash('sha256').update(input).digest('hex').slice(0, len);
}

async function buildObsPoolTemplate(): Promise<ObsPoolTemplate> {
  let keepRoot = '';
  const fakeContext = { after: () => undefined } as unknown as test.TestContext;
  const fx = makeFixture(fakeContext, { 'search.js': 'export const empty = null;\n' });
  keepRoot = fx.root;
  assert.equal((await fx.run(['task', 'add', 'First task', '--change', '--owner', 'ana'])).code, 0);
  assert.equal((await fx.run(['task', 'add', 'Second task', '--change', '--owner', 'ana'])).code, 0);
  const reproduced = await fx.run([
    'task', 'reproduce', 'task-1', '--accept-passing-base', '--', process.execPath, '-e',
    "require('node:test')('loads', async () => { await import('./search.js'); });",
  ]);
  assert.equal(reproduced.code, 0, reproduced.stderr);
  const storePath = defaultWorkStorePath(fx.stateDir());
  const added = JSON.parse(readFileSync(storePath, 'utf8')) as { readonly items: readonly { readonly binding: { readonly worktreeRoot: string } }[] };
  const worktree = added.items[0]?.binding.worktreeRoot ?? '';
  writeFileSync(join(worktree, 'search.js'), 'export const empty = [];\n');
  fx.git(worktree, 'commit', '-am', 'change');
  assert.equal((await fx.run(['task', 'run-checks', 'task-1'])).code, 0);
  assert.equal((await fx.run(['task', 'record-review', 'task-1', '--pass', '--by', 'reviewer', '--evidence', 'ok'])).code, 0);
  fx.git(fx.repo, 'merge', '--ff-only', 'svega/task-1');
  return {
    root: keepRoot,
    relWorktrees: added.items.map((item) => relative(keepRoot, item.binding.worktreeRoot)),
  };
}

async function cloneObsPoolFixture(t: test.TestContext): Promise<ReturnType<typeof makeFixture>> {
  obsPoolTemplatePromise ??= buildObsPoolTemplate();
  const tpl = await obsPoolTemplatePromise;
  const cacheRoot = resolveCacheRoot();
  mkdirSync(cacheRoot, { recursive: true });
  const root = realpathSync(mkdtempSync(join(cacheRoot, 'svega-work-cli-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  copyDirSync(tpl.root, root);
  const hashMap = new Map<string, string>();
  const oldCandidates = [
    join(tpl.root, 'repo'),
    join(tpl.root, 'repo', '.git'),
    ...tpl.relWorktrees.map((relWt) => join(tpl.root, relWt)),
  ];
  for (const oldPath of oldCandidates) {
    const newPath = join(root, relative(tpl.root, oldPath));
    for (const len of [12, 16]) {
      const oldH = sha256PrefixObs(oldPath, len);
      const newH = sha256PrefixObs(newPath, len);
      if (oldH !== newH) hashMap.set(oldH, newH);
    }
  }
  const renameDirsBottomUp = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const full = join(dir, entry.name);
      renameDirsBottomUp(full);
      const mapped = hashMap.get(entry.name);
      if (mapped !== undefined) renameSync(full, join(dir, mapped));
    }
  };
  renameDirsBottomUp(join(root, 'cache'));
  const rewriteFiles = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === 'objects' || entry.name === 'index') continue;
      const full = join(dir, entry.name);
      const st = lstatSync(full, { throwIfNoEntry: false });
      if (st === undefined || st.isSymbolicLink()) continue;
      if (st.isDirectory()) rewriteFiles(full);
      else if (st.isFile() && st.size > 0 && st.size < 262_144) {
        const buf = readFileSync(full);
        if (buf.includes(0)) continue;
        let text = buf.toString('utf8');
        let changed = false;
        if (text.includes(tpl.root)) { text = text.replaceAll(tpl.root, root); changed = true; }
        for (const [oldH, newH] of hashMap) {
          if (text.includes(oldH)) { text = text.replaceAll(oldH, newH); changed = true; }
        }
        if (changed) writeFileSync(full, text);
      }
    }
  };
  rewriteFiles(root);
  const repo = join(root, 'repo');
  const home = join(root, 'home');
  const cacheDir = join(root, 'cache');
  const nodeBin = join(root, 'node-bin');
  if (!lstatSync(join(nodeBin, 'node'), { throwIfNoEntry: false })) {
    mkdirSync(nodeBin, { recursive: true });
    symlinkSync(process.execPath, join(nodeBin, 'node'));
  }
  const offlineEnv = envWithoutGh({
    HOME: home,
    TMPDIR: root,
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_CACHE_HOME: join(home, '.cache'),
    SVEGA_CACHE_DIR: cacheDir,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: join(home, '.gitconfig'),
    GIT_ATTR_NOSYSTEM: '1',
  }, root);
  const baseEnv = { ...offlineEnv, PATH: `${nodeBin}${delimiter}${offlineEnv.PATH}` };
  return {
    root,
    repo,
    home,
    cacheDir,
    env: baseEnv,
    git: () => '',
    run: async (args, opts = {}) => runCliInProcess(
      ['--cwd', opts.cwd ?? repo, '--home', home, ...args],
      { cwd: opts.cwd ?? repo, env: opts.env ?? baseEnv, timeoutMs: 60_000 },
    ),
    stateDir: () => resolveRepoStateDir(join(repo, '.git'), baseEnv),
  };
}

describe('cli task observation pool failures', { concurrency: 6 }, () => {
for (const gh of [
  'absent', 'unreachable', 'logged-out', 'no-remote', 'non-github',
  'mismatched', 'partial', 'repo-partial', 'repo-malformed', 'malformed',
] as const) {
  const merged = DISCOVERY_FAILURES.includes(gh);
  test(`task status and next ${merged ? 'record' : 'do not record'} a local merge with multiple open tasks and ${gh} gh`, async (t) => {
    const fx = await cloneObsPoolFixture(t);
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
  });
}

});

test('task status and next do not record a local merge with multiple open tasks and hanging gh', async (t) => {
  const fx = await cloneObsPoolFixture(t);
  const storePath = defaultWorkStorePath(fx.stateDir());
  const env = environment(fx, 'hanging');
  const hangLog = join(fx.root, 'fake-gh-hanging', 'hang.log');
  const realSetTimeout = globalThis.setTimeout;
  const realClearTimeout = globalThis.clearTimeout;
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  let seenHangs = 0;
  let stopped = false;
  let pollHandle: ReturnType<typeof setTimeout> | undefined;
  const schedulePoll = () => {
    if (stopped) return;
    pollHandle = realSetTimeout(() => {
      if (stopped) return;
      let count = 0;
      try {
        count = readFileSync(hangLog, 'utf8').split('\n').filter(Boolean).length;
      } catch {}
      if (count > seenHangs) {
        seenHangs = count;
        pollHandle = realSetTimeout(() => {
          if (!stopped) t.mock.timers.tick(5_100);
          schedulePoll();
        }, 15);
        return;
      }
      schedulePoll();
    }, 10);
  };
  schedulePoll();
  try {
    const next = await fx.run(['task', 'next', '--json'], { env });
    assert.equal(next.code, 0, next.stderr);
    const actions = JSON.parse(next.stdout) as readonly { readonly id: string; readonly actor: string; readonly action: string; readonly command?: string }[];
    assert.ok(actions.some(({ id }) => id === 'task-2'));
    assert.equal(actions.some(({ id }) => id === 'task-1'), true);
    assert.ok(actions.every(({ command }) => !/pr create|task merge/.test(command ?? '')));
    const held = actions.find(({ id }) => id === 'task-1');
    assert.equal(held?.actor, 'none');
    assert.equal(held?.command, undefined);
    assert.match(held?.action ?? '', /unavailable.*retry/i);

    const status = await fx.run(['task', 'status', '--json'], { env });
    assert.equal(status.code, 0, status.stderr);
    const value = JSON.parse(status.stdout) as { readonly remote: { readonly available: boolean } };
    assert.equal(value.remote.available, false);
    const stored = JSON.parse(readFileSync(storePath, 'utf8')) as { readonly items: readonly { readonly stage: string }[] };
    assert.equal(stored.items[0]?.stage, 'review-passed');
    assert.notEqual(stored.items[1]?.stage, 'merged');
    assert.equal(seenHangs, 2);
  } finally {
    stopped = true;
    if (pollHandle !== undefined) realClearTimeout(pollHandle);
  }
});
