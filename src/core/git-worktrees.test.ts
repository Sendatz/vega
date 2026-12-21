import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import test, { type TestContext } from 'node:test';

import { copyDirSync } from './cache.js';
import { execGit } from './git.js';
import {
  commondirFailure,
  listArgs,
  lockedFailure,
  probeArgs,
  skip,
  type Failure,
} from './git-worktrees.test.fixture.js';

let cachedRealGit: string | undefined;
let cachedFixtureTemplate: { readonly root: string; readonly listing: string; readonly gitShim: string } | undefined;

function getFixtureTemplate(): { readonly realGit: string; readonly root: string; readonly listing: string; readonly gitShim: string } {
  cachedRealGit ??= execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
  if (cachedFixtureTemplate === undefined) {
    const tplRoot = realpathSync(mkdtempSync(join(tmpdir(), 'svega-git-wt-tpl-')));
    process.once('exit', () => {
      try {
        rmSync(tplRoot, { recursive: true, force: true });
      } catch {}
    });
    const tplRepo = join(tplRoot, 'repo');
    mkdirSync(tplRepo);
    const git = (...args: string[]) => execFileSync(cachedRealGit ?? 'git', args, { cwd: tplRepo, encoding: 'utf8' });
    git('init', '--template=', '-q', '-b', 'main');
    git('-c', 'user.name=test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'base', '--allow-empty');
    git('worktree', 'add', '-q', '--detach', join(tplRoot, 'peer'));
    const isProbe = [
      `[ "$#" -eq ${probeArgs.length} ]`,
      ...probeArgs.map((arg, index) => `[ "$${index + 1}" = '${arg}' ]`),
    ].join(' && ');
    const gitShim = join(tplRoot, 'shared-git-shim');
    writeFileSync(gitShim, `#!/bin/sh
dir="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
if ${isProbe}; then
  printf '%s\\n' "$*" >> "$dir/probes"
  exec '${cachedRealGit}' "$@"
fi
printf '%s\\n' "$*" >> "$dir/calls"
n=0
if [ -f "$dir/count" ]; then read -r n < "$dir/count"; fi
n=$((n + 1))
printf '%s\\n' "$n" > "$dir/count"
if [ -f "$dir/$n.stderr" ]; then
  cat "$dir/$n.stderr" >&2
  read -r exit_code < "$dir/$n.exit"
  exit "$exit_code"
fi
exec '${cachedRealGit}' "$@"
`);
    chmodSync(gitShim, 0o755);
    cachedFixtureTemplate = { root: tplRoot, listing: git(...listArgs), gitShim };
  }
  return { realGit: cachedRealGit, root: cachedFixtureTemplate.root, listing: cachedFixtureTemplate.listing, gitShim: cachedFixtureTemplate.gitShim };
}

function makeFixture(t: TestContext, failures: readonly Failure[], expectedProbes = 0) {
  const tpl = getFixtureTemplate();
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'svega-git-worktrees-')));
  const repo = join(root, 'repo');
  const peer = join(root, 'peer');
  const log = join(root, 'calls');
  const probeLog = join(root, 'probes');
  copyDirSync(join(tpl.root, 'repo'), repo);
  copyDirSync(join(tpl.root, 'peer'), peer);
  writeFileSync(join(repo, '.git', 'worktrees', 'peer', 'gitdir'), `${join(peer, '.git')}\n`);
  writeFileSync(join(peer, '.git'), `gitdir: ${join(repo, '.git', 'worktrees', 'peer')}\n`);
  const listing = tpl.listing.replaceAll(tpl.root, root);
  const fail = (next: readonly Failure[]) => next.forEach((failure, index) => {
    writeFileSync(join(root, `${index + 1}.stderr`), failure.stderr);
    writeFileSync(join(root, `${index + 1}.exit`), String(failure.exitCode ?? 128));
  });
  fail(failures);
  symlinkSync(tpl.gitShim, join(root, 'git'));
  const path = process.env['PATH'];
  process.env['PATH'] = `${root}${delimiter}${path ?? ''}`;
  const logged = (file: string) => (existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(Boolean) : []);
  t.after(() => {
    const probes = logged(probeLog);
    process.env['PATH'] = path;
    rmSync(root, { recursive: true, force: true });
    assert.deepEqual(probes, Array.from({ length: expectedProbes }, () => probeArgs.join(' ')));
  });
  return {
    root,
    repo,
    listing,
    fail,
    calls: () => logged(log),
  };
}

test('worktree list retries an ambiguous relative diagnostic read from a nested directory', { skip }, async (t) => {
  const fx = makeFixture(t, [], 1);
  const nested = join(fx.repo, 'nested');
  const directory = '.git/worktrees/pe\nwarning: er';
  mkdirSync(nested);
  mkdirSync(join(fx.repo, directory), { recursive: true });
  fx.fail([commondirFailure(directory)]);
  assert.equal(await execGit(nested, listArgs), fx.listing);
  assert.deepEqual(fx.calls(), [listArgs.join(' '), listArgs.join(' ')]);
});

test('the git shim does not count a combined argument as a common directory probe', { skip }, async (t) => {
  const fx = makeFixture(t, []);
  const combined = probeArgs.join(' ');
  await assert.rejects(execGit(fx.repo, [combined]), { code: 1 });
  assert.deepEqual(fx.calls(), [combined]);
});

test('worktree list retries a locked read under an absolute common directory with spaces and quotes', { skip }, async (t) => {
  const fx = makeFixture(t, []);
  const directory = join(fx.root, "common dir's.git", 'worktrees', 'task-3');
  fx.fail([lockedFailure(directory)]);
  assert.equal(await execGit(fx.repo, listArgs), fx.listing);
  assert.equal(fx.calls().length, 2);
});
