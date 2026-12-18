import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import test, { type TestContext } from 'node:test';

import { copyDirSync } from './cache.js';
import { execGit } from './git.js';

const listArgs = ['worktree', 'list', '--porcelain', '-z'];
const probeArgs = ['rev-parse', '--path-format=absolute', '--git-common-dir'];

interface Failure {
  readonly stderr: string;
  readonly exitCode?: number;
}

function commondirFailure(directory: string): Failure {
  return { stderr: `fatal: failed to read ${directory}/commondir: Success\n` };
}

function lockedFailure(directory: string, reason = 'No such file or directory'): Failure {
  return { stderr: `fatal: failed to read '${directory}/locked': ${reason}\n` };
}

const unrelated: Failure = { stderr: 'fatal: not a git repository\n' };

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

async function assertFails(cwd: string, args: readonly string[], failure: Failure): Promise<void> {
  await assert.rejects(execGit(cwd, args), { code: failure.exitCode ?? 128, stderr: failure.stderr });
}

const skip = process.platform === 'win32';

for (const [attempt, failures] of [
  [1, []],
  [2, [commondirFailure('.git/worktrees/peer')]],
  [3, [commondirFailure('.git/worktrees/peer'), commondirFailure('/srv/bare.git/worktrees/peer')]],
] as const) {
  test(`worktree list returns the untouched listing on attempt ${attempt}`, { skip }, async (t) => {
    const fx = makeFixture(t, failures);
    assert.ok(fx.listing.includes('\0'));
    assert.equal(await execGit(fx.repo, listArgs), fx.listing);
    assert.equal(fx.calls().length, attempt);
  });
}

for (const [name, failure] of [
  ['a line feed in the directory', commondirFailure('/srv/line\nbreak/repo.git/worktrees/peer')],
  ['a line feed in the worktree identifier', commondirFailure('.git/worktrees/pe\ner')],
  ['no reason after the path', { stderr: 'fatal: failed to read .git/worktrees/peer/commondir\n' }],
  ['an earlier warning', { stderr: `warning: unrelated\n${commondirFailure('.git/worktrees/peer').stderr}` }],
  ['a complete commondir message on the last line', commondirFailure('meta\nfatal: failed to read x/worktrees/peer')],
] as const) {
  test(`worktree list retries a commondir failure with ${name}`, { skip }, async (t) => {
    const fx = makeFixture(t, [failure]);
    assert.equal(await execGit(fx.repo, listArgs), fx.listing);
    assert.equal(fx.calls().length, 2);
  });
}

const ambiguousDirectories = [
  ['a warning token in the repository path', 'meta\nwarning: retained/worktrees/peer', true],
  ['a hint token in the worktree identifier', '.git/worktrees/pe\nhint: er', false],
  ['an error token in the worktree identifier', '.git/worktrees/pe\nerror: er', false],
  ['a fatal token in the worktree identifier', '.git/worktrees/pe\nfatal: er', false],
  ['a failed read token in the worktree identifier', '.git/worktrees/pe\nfatal: failed to read er', false],
] as const;

for (const [name, directory, absolute] of ambiguousDirectories) {
  for (const [preamble, leading] of [['', ''], [' after an earlier warning', 'warning: unrelated\n']] as const) {
    test(`worktree list retries an existing directory with ${name}${preamble}`, { skip }, async (t) => {
      const fx = makeFixture(t, [], absolute ? 0 : 1);
      const path = absolute ? join(fx.root, directory) : directory;
      mkdirSync(resolve(fx.repo, path), { recursive: true });
      fx.fail([{ stderr: `${leading}${commondirFailure(path).stderr}` }]);
      assert.equal(await execGit(fx.repo, listArgs), fx.listing);
      assert.equal(fx.calls().length, 2);
    });
  }

  test(`worktree list does not retry a missing directory with ${name}`, { skip }, async (t) => {
    const fx = makeFixture(t, [], absolute ? 0 : 1);
    const failure = commondirFailure(absolute ? join(fx.root, directory) : directory);
    fx.fail([failure]);
    await assertFails(fx.repo, listArgs, failure);
    assert.equal(fx.calls().length, 1);
  });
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

test('worktree list does not retry when the ambiguous metadata directory is a file', { skip }, async (t) => {
  const fx = makeFixture(t, [], 1);
  const directory = '.git/worktrees/pe\nwarning: er';
  mkdirSync(join(fx.repo, '.git/worktrees'), { recursive: true });
  writeFileSync(join(fx.repo, directory), '');
  const failure = commondirFailure(directory);
  fx.fail([failure]);
  await assertFails(fx.repo, listArgs, failure);
  assert.equal(fx.calls().length, 1);
});

test('the git shim does not count a combined argument as a common directory probe', { skip }, async (t) => {
  const fx = makeFixture(t, []);
  const combined = probeArgs.join(' ');
  await assert.rejects(execGit(fx.repo, [combined]), { code: 1 });
  assert.deepEqual(fx.calls(), [combined]);
});

test('worktree list keeps its arguments when the caller reuses the array', { skip }, async (t) => {
  const failure = commondirFailure('.git/worktrees/peer');
  const fx = makeFixture(t, [failure, failure]);
  const args = [...listArgs];
  const read = execGit(fx.repo, args);
  args.splice(0, args.length, 'worktree', 'add', '-q', '--detach', '../second');
  assert.equal(await read, fx.listing);
  assert.deepEqual(fx.calls(), Array.from({ length: 3 }, () => listArgs.join(' ')));
});

test('worktree list stops after three commondir failures with the last error', { skip }, async (t) => {
  const last = commondirFailure('.git/worktrees/third');
  const fx = makeFixture(t, [commondirFailure('.git/worktrees/first'), commondirFailure('worktrees/second'), last]);
  await assertFails(fx.repo, listArgs, last);
  assert.equal(fx.calls().length, 3);
});

test('worktree list stops at an unrelated failure after a commondir failure', { skip }, async (t) => {
  const fx = makeFixture(t, [commondirFailure('.git/worktrees/peer'), unrelated]);
  await assertFails(fx.repo, listArgs, unrelated);
  assert.equal(fx.calls().length, 2);
});

for (const [name, failure] of [
  ['an unrelated failure', unrelated],
  ['another metadata file', { stderr: 'fatal: failed to read .git/worktrees/peer/gitdir: Success\n' }],
  ['a nested path', commondirFailure('.git/worktrees/peer/nested')],
  ['a suffixed file name', { stderr: 'fatal: failed to read .git/worktrees/peer/commondir.lock: Success\n' }],
  ['a path below commondir', { stderr: 'fatal: failed to read .git/worktrees/peer/commondir/extra: Success\n' }],
  ['a distinct file named after commondir', {
    stderr: 'fatal: failed to read .git/worktrees/peer/commondir:backup: No such file or directory\n',
  }],
  ['a distinct file name without a reason', { stderr: 'fatal: failed to read .git/worktrees/peer/commondir:backup\n' }],
  ['a distinct file name ending in a colon', { stderr: 'fatal: failed to read .git/worktrees/peer/commondir:backup: message\n' }],
  ['a line after the reason', { stderr: 'fatal: failed to read .git/worktrees/peer/commondir: Success\nmore\n' }],
  ['an empty worktree identifier', commondirFailure('.git/worktrees/')],
  ['a commondir path in a later warning', {
    stderr: 'fatal: failed to read .git/HEAD: Success\nwarning: /srv/worktrees/peer/commondir: Success\n',
  }],
  ['a commondir path in a later error', {
    stderr: 'fatal: failed to read .git/config\nerror: /srv/worktrees/peer/commondir: Success\n',
  }],
  ['a commondir failure before an unrelated fatal', {
    stderr: `${commondirFailure('.git/worktrees/peer').stderr}${unrelated.stderr}`,
  }],
  ['another exit status', { ...commondirFailure('.git/worktrees/peer'), exitCode: 1 }],
] as const) {
  test(`worktree list does not retry ${name}`, { skip }, async (t) => {
    const fx = makeFixture(t, [failure]);
    await assertFails(fx.repo, listArgs, failure);
    assert.equal(fx.calls().length, 1);
  });
}

for (const [name, separator] of [
  ['carriage return', '\r'],
  ['line feed', '\n'],
  ['vertical tab', '\v'],
  ['form feed', '\f'],
  ['next line', '\u0085'],
  ['line separator', '\u2028'],
  ['paragraph separator', '\u2029'],
  ['NUL', '\0'],
] as const) {
  for (const [location, directory] of [
    ['worktree identifier', `.git/worktrees/task-3${separator}warning`],
    ['common directory', `/srv/repo${separator}/common.git/worktrees/task-3`],
  ] as const) {
    test(`worktree list does not retry a locked path with ${name} in the ${location}`, { skip }, async (t) => {
      const failure = lockedFailure(directory);
      const fx = makeFixture(t, [failure]);
      await assertFails(fx.repo, listArgs, failure);
      assert.equal(fx.calls().length, 1);
    });
  }
}

for (const args of [
  ['worktree', 'add', '-q', '--detach', '../second'],
  ['worktree', 'remove', '../peer'],
  ['worktree', 'list', '--porcelain'],
  [...listArgs, '--verbose'],
]) {
  test(`git ${args.join(' ')} is never retried on a commondir failure`, { skip }, async (t) => {
    const failure = commondirFailure('.git/worktrees/peer');
    const fx = makeFixture(t, [failure]);
    await assertFails(fx.repo, args, failure);
    assert.deepEqual(fx.calls(), [args.join(' ')]);
  });
}

for (const [attempt, failures] of [
  [2, [lockedFailure('.git/worktrees/task-3')]],
  [3, [lockedFailure('.git/worktrees/task-3'), lockedFailure('.git/worktrees/task-3')]],
] as const) {
  test(`worktree list retries a transient locked read through attempt ${attempt}`, { skip }, async (t) => {
    const fx = makeFixture(t, failures);
    assert.equal(await execGit(fx.repo, listArgs), fx.listing);
    assert.equal(fx.calls().length, attempt);
  });
}

test('worktree list retries a locked read under an absolute common directory with spaces and quotes', { skip }, async (t) => {
  const fx = makeFixture(t, []);
  const directory = join(fx.root, "common dir's.git", 'worktrees', 'task-3');
  fx.fail([lockedFailure(directory)]);
  assert.equal(await execGit(fx.repo, listArgs), fx.listing);
  assert.equal(fx.calls().length, 2);
});

test('worktree list preserves the third locked read error', { skip }, async (t) => {
  const last = lockedFailure('.git/worktrees/task-3');
  const fx = makeFixture(t, [
    lockedFailure('.git/worktrees/task-1'),
    lockedFailure('.git/worktrees/task-2'),
    last,
  ]);
  await assertFails(fx.repo, listArgs, last);
  assert.equal(fx.calls().length, 3);
});

for (const [name, failure] of [
  ['a permission error', lockedFailure('.git/worktrees/task-3', 'Permission denied')],
  ['an empty worktree identifier', lockedFailure('.git/worktrees/')],
  ['a dot worktree identifier', lockedFailure('.git/worktrees/.')],
  ['a dot-dot worktree identifier', lockedFailure('.git/worktrees/..')],
  ['a suffix after locked', { stderr: "fatal: failed to read '.git/worktrees/task-3/locked.backup': No such file or directory\n" }],
  ['a trailing diagnostic', { stderr: `${lockedFailure('.git/worktrees/task-3').stderr}more\n` }],
  ['a path outside worktrees', lockedFailure('.git/locked')],
  ['a nested worktree identifier', lockedFailure('.git/worktrees/task-3/nested')],
  ['a non-128 exit status', { ...lockedFailure('.git/worktrees/task-3'), exitCode: 1 }],
] as const) {
  test(`worktree list does not retry ${name} for a locked read`, { skip }, async (t) => {
    const fx = makeFixture(t, [failure]);
    await assertFails(fx.repo, listArgs, failure);
    assert.equal(fx.calls().length, 1);
  });
}

for (const args of [
  ['worktree', 'add', '-q', '--detach', '../second'],
  ['worktree', 'list', '--porcelain'],
]) {
  test(`git ${args.join(' ')} is never retried on a locked read`, { skip }, async (t) => {
    const failure = lockedFailure('.git/worktrees/task-3');
    const fx = makeFixture(t, [failure]);
    await assertFails(fx.repo, args, failure);
    assert.deepEqual(fx.calls(), [args.join(' ')]);
  });
}
