import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { pathToFileURL } from 'node:url';
import { copyTemplateDirSync, ensureDir, resolveCacheRoot } from '../core/cache.js';
import { tryCommitAllLooseSync, tryExecGitSyncInProcess } from '../core/git.js';
import { withCandidate, type Candidate, type CandidateInput } from './candidate.js';
import { withLandedCandidate } from './landed-candidate.js';

function git(cwd: string, ...args: string[]): string {
  const full = ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgSign=false', ...args];
  const fast = tryExecGitSyncInProcess(cwd, full);
  if (fast !== undefined) return fast.trim();
  return execFileSync('git', full, {
    cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

async function commit(cwd: string, files: Readonly<Record<string, string>>): Promise<string> {
  for (const [name, body] of Object.entries(files)) {
    await mkdir(dirname(join(cwd, name)), { recursive: true });
    await writeFile(join(cwd, name), body);
  }
  const fast = tryCommitAllLooseSync(cwd, { message: 'c', allowEmpty: true, authorName: 't', authorEmail: 't@example.invalid' });
  if (fast !== undefined) return fast;
  git(cwd, 'add', '-A');
  git(cwd, 'commit', '-q', '--allow-empty', '-m', 'c');
  return git(cwd, 'rev-parse', 'HEAD');
}

let cachedCandidateTestTpl: { readonly dir: string; readonly base: string; readonly head: string } | undefined;

function getCandidateTestTemplate(): { readonly dir: string; readonly base: string; readonly head: string } {
  if (cachedCandidateTestTpl === undefined) {
    const tplRoot = realpathSync(mkdtempSync(join(tmpdir(), 'svega-cand-test-tpl-')));
    process.once('exit', () => {
      try {
        rmSync(tplRoot, { recursive: true, force: true });
      } catch {}
    });
    const tplRepo = join(tplRoot, 'Repo');
    mkdirSync(tplRepo);
    git(tplRepo, 'init', '--template=', '-q', '-b', 'main');
    writeFileSync(join(tplRepo, 'a.txt'), 'a\n');
    git(tplRepo, 'add', '-A');
    git(tplRepo, 'commit', '-q', '--allow-empty', '-m', 'c');
    const base = git(tplRepo, 'rev-parse', 'HEAD');
    git(tplRepo, 'checkout', '-q', '-b', 'topic');
    writeFileSync(join(tplRepo, 'b.txt'), 'b\n');
    git(tplRepo, 'add', '-A');
    git(tplRepo, 'commit', '-q', '--allow-empty', '-m', 'c');
    const head = git(tplRepo, 'rev-parse', 'HEAD');
    git(tplRepo, 'checkout', '-q', 'main');
    cachedCandidateTestTpl = { dir: tplRepo, base, head };
  }
  return cachedCandidateTestTpl;
}

async function fixture(t: TestContext): Promise<{ root: string; repo: string; cache: string; base: string; head: string; input: CandidateInput }> {
  const cacheRoot = resolveCacheRoot();
  await ensureDir(cacheRoot);
  const root = await realpath(await mkdtemp(join(cacheRoot, 'svega-candidate-test-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const repo = join(root, 'Repo');
  const cache = join(root, 'cache');
  const tpl = getCandidateTestTemplate();
  copyTemplateDirSync(tpl.dir, repo);
  return { root, repo, cache, base: tpl.base, head: tpl.head, input: { repoRoot: repo, cacheRoot: cache, baseSha: tpl.base, headSha: tpl.head, trunkSha: tpl.base } };
}

async function snapshot(repo: string): Promise<string> {
  const hash = createHash('sha256');
  const walk = (dir: string, relPrefix: string): void => {
    for (const name of readdirSync(dir).sort()) {
      const rel = relPrefix === '' ? name : `${relPrefix}/${name}`;
      const full = join(dir, name);
      const st = lstatSync(full);
      if (st.isSymbolicLink()) {
        hash.update(`L:${rel}:${readlinkSync(full)}\0`);
      } else if (st.isDirectory()) {
        hash.update(`D:${rel}\0`);
        walk(full, rel);
      } else if (st.isFile()) {
        hash.update(`F:${rel}:${st.mode & 0o777}\0`);
        hash.update(readFileSync(full));
        hash.update('\0');
      }
    }
  };
  walk(repo, '');
  return hash.digest('hex');
}

async function rejectsWithoutUse(input: CandidateInput, message: RegExp): Promise<void> {
  let calls = 0;
  await assert.rejects(withCandidate(input, async () => { calls++; }), message);
  assert.equal(calls, 0);
}

async function leftovers(cache: string): Promise<string[]> {
  return existsSync(cache) ? readdir(cache) : [];
}

test('fast forward yields head in an external repository and leaves the target untouched', async (t) => {
  const { repo, cache, base, head, input } = await fixture(t);
  await writeFile(join(repo, 'a.txt'), 'dirty\n');
  await writeFile(join(repo, 'untracked.txt'), 'u\n');
  const before = await snapshot(repo);
  let external = '';
  const result = await withCandidate(input, async (c) => {
    external = c.repoRoot;
    assert.ok(c.repoRoot.startsWith(join(cache, '/')));
    assert.deepEqual(
      { ...c, repoRoot: '' },
      { repoRoot: '', baseSha: base, headSha: head, trunkSha: base, candidateSha: head, candidateTreeSha: git(repo, 'rev-parse', `${head}^{tree}`), changedPaths: ['b.txt'] },
    );
    assert.equal(git(c.repoRoot, 'rev-parse', 'HEAD'), head);
    assert.equal(git(c.repoRoot, 'cat-file', 'blob', `${c.candidateSha}:b.txt`), 'b');
    assert.equal(git(c.repoRoot, 'remote'), '');
    return 'value';
  });
  assert.equal(result, 'value');
  assert.equal(existsSync(external), false);
  assert.equal(await snapshot(repo), before);
});

test('cleans up when the callback throws', async (t) => {
  const { cache, input } = await fixture(t);
  await assert.rejects(withCandidate(input, async () => { throw new Error('boom'); }), /boom/);
  assert.deepEqual(await leftovers(cache), []);
});

test('works from a linked worktree with commits no ref reaches', async (t) => {
  const { root, repo, input, base } = await fixture(t);
  const linked = join(root, 'linked');
  git(repo, 'worktree', 'add', '-q', '--detach', linked, base);
  const local = await commit(linked, { 'local.txt': 'l\n' });
  await withCandidate({ ...input, repoRoot: linked, headSha: local }, async (c) => {
    assert.equal(c.candidateSha, local);
    assert.deepEqual(c.changedPaths, ['local.txt']);
  });
});

test('works from a shallow checkout', async (t) => {
  const { root, repo, input } = await fixture(t);
  git(repo, 'checkout', '-q', 'topic');
  const next = await commit(repo, { 'c.txt': 'c\n' });
  const shallow = join(root, 'shallow');
  git(root, 'clone', '-q', '--depth', '2', '--branch', 'topic', pathToFileURL(repo).href, shallow);
  const parent = git(shallow, 'rev-parse', 'HEAD~1');
  await withCandidate({ ...input, repoRoot: shallow, baseSha: parent, trunkSha: parent, headSha: next }, async (c: Candidate) => {
    assert.deepEqual(c.changedPaths, ['c.txt']);
    git(c.repoRoot, 'log', '--oneline', c.candidateSha);
  });
});

async function withGraft(repo: string, child: string, parent: string, verify: () => Promise<void>): Promise<void> {
  const grafts = join(repo, '.git', 'info', 'grafts');
  await ensureDir(dirname(grafts));
  const entry = `${child} ${parent}\n`;
  await writeFile(grafts, entry);
  assert.equal(git(repo, 'rev-parse', `${child}^1`), parent);
  const before = await snapshot(repo);
  await verify();
  assert.equal(await readFile(grafts, 'utf8'), entry);
  assert.equal(await snapshot(repo), before);
}

test('materializes the same merge when a graft hides its first parent', async (t) => {
  const { repo, cache, head: topic } = await fixture(t);
  const parent = await commit(repo, { 'main.txt': 'main\n' });
  git(repo, 'merge', '-q', '--no-ff', '-m', 'merge', 'topic');
  const merge = git(repo, 'rev-parse', 'HEAD');
  const input = { repoRoot: repo, cacheRoot: cache, mergeCommitSha: merge };
  const inspect = () => withLandedCandidate(input, async ({ repoRoot, ...candidate }) => {
    assert.equal(git(repoRoot, 'rev-parse', 'HEAD^1'), parent);
    assert.equal(await readFile(join(repoRoot, 'b.txt'), 'utf8'), 'b\n');
    return candidate;
  });
  const control = await inspect();
  assert.deepEqual(control, {
    baseSha: parent, headSha: merge, trunkSha: parent, candidateSha: merge,
    candidateTreeSha: git(repo, 'rev-parse', 'HEAD^{tree}'), changedPaths: ['b.txt'],
  });
  await withGraft(repo, merge, topic, async () => {
    assert.deepEqual(await inspect(), control);
  });
});

test('rejects ancestry invented by a graft before creating a candidate', async (t) => {
  const { repo, cache, base, input } = await fixture(t);
  const orphan = git(repo, 'commit-tree', 'HEAD^{tree}', '-m', 'unrelated');
  await withGraft(repo, orphan, base, async () => {
    await rejectsWithoutUse({ ...input, headSha: orphan, materialize: true }, /not an ancestor/);
    assert.equal(existsSync(cache), false);
  });
});

test('ignores repository environment variables inherited from a git hook', async (t) => {
  const { root, input, head } = await fixture(t);
  const saved = process.env['GIT_DIR'];
  process.env['GIT_DIR'] = join(root, 'elsewhere');
  try {
    assert.equal(await withCandidate(input, async (c) => c.candidateSha), head);
  } finally {
    if (saved === undefined) delete process.env['GIT_DIR'];
    else process.env['GIT_DIR'] = saved;
  }
});

test('rejects missing, abbreviated, non-commit and unrelated input', async (t) => {
  const { repo, cache, input, base, head } = await fixture(t);
  git(repo, 'tag', '-a', 'v1', '-m', 'v1', base);
  git(repo, 'checkout', '-q', '--orphan', 'other');
  const orphan = await commit(repo, { 'o.txt': 'o\n' });
  await rejectsWithoutUse({ ...input, headSha: '0'.repeat(base.length) }, /commit/);
  await rejectsWithoutUse({ ...input, headSha: head.slice(0, 12) }, /full lowercase/);
  await rejectsWithoutUse({ ...input, headSha: head.toUpperCase() }, /full lowercase/);
  await rejectsWithoutUse({ ...input, headSha: 'topic' }, /full lowercase/);
  await rejectsWithoutUse({ ...input, baseSha: git(repo, 'rev-parse', 'v1') }, /commit/);
  await rejectsWithoutUse({ ...input, baseSha: git(repo, 'rev-parse', `${base}^{tree}`) }, /commit/);
  await rejectsWithoutUse({ ...input, headSha: orphan }, /ancestor/);
  await rejectsWithoutUse({ ...input, trunkSha: orphan }, /ancestor/);
  await rejectsWithoutUse({ ...input, baseSha: head }, /ancestor/);
  assert.deepEqual(await leftovers(cache), []);
});

test('refuses a cache root physically inside the target repository', async (t) => {
  const { root, repo, input, base } = await fixture(t);
  const linked = join(root, 'linked');
  git(repo, 'worktree', 'add', '-q', '--detach', linked, base);
  await symlink(repo, join(root, 'alias'));
  await mkdir(join(repo, 'sub'));
  await symlink(join(repo, 'sub'), join(root, 'deep-alias'));
  const inside = [
    repo,
    join(repo, 'cache'),
    join(repo, '.git', 'cache'),
    join(linked, 'cache'),
    join(root, 'alias', 'cache'),
    join(root, 'deep-alias', 'cache'),
    ...(existsSync(join(root, 'repo')) ? [join(root, 'repo', 'cache')] : []),
  ];
  for (const cacheRoot of inside) {
    await rejectsWithoutUse({ ...input, cacheRoot }, /outside the target repository/);
  }
  for (const directory of [repo, join(repo, '.git'), linked, join(repo, 'sub')]) {
    assert.equal((await readdir(directory)).some((name) => name === 'cache' || name.startsWith('candidate-')), false, directory);
  }
});

test('refuses a cache root behind a dangling symlink into the target', async (t) => {
  const { root, repo, input } = await fixture(t);
  await symlink(join(repo, 'later'), join(root, 'dangling'));
  await rejectsWithoutUse({ ...input, cacheRoot: join(root, 'dangling', 'cache') }, /ENOENT/);
  assert.equal(existsSync(join(repo, 'later')), false);
});

async function diverge(repo: string, trunk: Readonly<Record<string, string>>): Promise<string> {
  git(repo, 'checkout', '-q', 'main');
  return commit(repo, trunk);
}

test('merges head into a divergent trunk and points only the external HEAD at it', async (t) => {
  const { repo, input, head } = await fixture(t);
  const trunk = await diverge(repo, { 'trunk.txt': 't\n' });
  const before = await snapshot(repo);
  const run = (): Promise<Candidate> => withCandidate({ ...input, trunkSha: trunk }, async (c) => {
    assert.equal(git(c.repoRoot, 'rev-parse', 'HEAD'), c.candidateSha);
    assert.equal(git(c.repoRoot, 'rev-parse', 'HEAD^{tree}'), c.candidateTreeSha);
    assert.deepEqual(git(c.repoRoot, 'rev-list', '--parents', '-n', '1', c.candidateSha).split(' '), [c.candidateSha, trunk, head]);
    assert.deepEqual(git(c.repoRoot, 'ls-tree', '--name-only', c.candidateTreeSha).split('\n'), ['a.txt', 'b.txt', 'trunk.txt']);
    assert.deepEqual(c.changedPaths, ['b.txt']);
    return c;
  });
  const first = await run();
  const second = await run();
  assert.equal(first.candidateSha, second.candidateSha);
  assert.match(first.candidateSha, /^[0-9a-f]{40}$/);
  assert.equal(await snapshot(repo), before);
});

test('lists old and new rename paths and deletions in order', async (t) => {
  const { repo, input } = await fixture(t);
  const base = await diverge(repo, { 'old.txt': 'same content\n', 'gone.txt': 'g\n' });
  git(repo, 'checkout', '-q', '-b', 'rename');
  git(repo, 'mv', 'old.txt', 'new name.txt');
  git(repo, 'rm', '-q', 'gone.txt');
  const head = await commit(repo, {});
  const trunk = await diverge(repo, { 'trunk.txt': 't\n' });
  await withCandidate({ ...input, baseSha: base, headSha: head, trunkSha: trunk }, async (c) => {
    assert.deepEqual(c.changedPaths, ['gone.txt', 'new name.txt', 'old.txt']);
  });
});

test('uses trunk when it already contains head', async (t) => {
  const { repo, input, base } = await fixture(t);
  const trunk = await diverge(repo, { 'trunk.txt': 't\n' });
  await withCandidate({ ...input, headSha: base, trunkSha: trunk }, async (c) => {
    assert.equal(c.candidateSha, trunk);
    assert.equal(git(c.repoRoot, 'rev-parse', 'HEAD'), trunk);
    assert.deepEqual(c.changedPaths, []);
  });
});

test('blocks a conflicting trunk without calling use', async (t) => {
  const { repo, cache, input } = await fixture(t);
  const trunk = await diverge(repo, { 'b.txt': 'trunk\n' });
  const before = await snapshot(repo);
  await rejectsWithoutUse({ ...input, trunkSha: trunk }, /Merge conflict/);
  assert.deepEqual(await leftovers(cache), []);
  assert.equal(await snapshot(repo), before);
});

test('applies the merge attributes committed on trunk', async (t) => {
  const { repo, input } = await fixture(t);
  const base = await diverge(repo, { '.gitattributes': 'log merge=union\nlock -merge\n', log: '1\n', lock: '1\n2\n3\n4\n5\n' });
  git(repo, 'checkout', '-q', '-b', 'attributes');
  const logHead = await commit(repo, { log: '1\nhead\n' });
  const lockHead = await commit(repo, { lock: 'head\n2\n3\n4\n5\n' });
  const trunk = await diverge(repo, { log: '1\ntrunk\n', lock: '1\n2\n3\n4\ntrunk\n' });
  await withCandidate({ ...input, baseSha: base, headSha: logHead, trunkSha: trunk }, async (c) => {
    assert.equal(git(c.repoRoot, 'cat-file', 'blob', `${c.candidateSha}:log`), '1\ntrunk\nhead');
  });
  await rejectsWithoutUse({ ...input, baseSha: base, headSha: lockHead, trunkSha: trunk }, /Merge conflict/);
});

test('ignores merge attributes configured outside the repository', async (t) => {
  const { root, repo, input } = await fixture(t);
  const trunk = await diverge(repo, { 'b.txt': 'trunk\n' });
  const clean = join(root, 'clean-config');
  const custom = join(root, 'custom-config');
  await mkdir(join(custom, 'git'), { recursive: true });
  await writeFile(join(custom, 'git', 'attributes'), 'b.txt merge=union\n');
  const saved = process.env['XDG_CONFIG_HOME'];
  try {
    for (const config of [clean, custom]) {
      process.env['XDG_CONFIG_HOME'] = config;
      await rejectsWithoutUse({ ...input, trunkSha: trunk }, /Merge conflict/);
    }
  } finally {
    if (saved === undefined) delete process.env['XDG_CONFIG_HOME'];
    else process.env['XDG_CONFIG_HOME'] = saved;
  }
});

test('uses the real head when the merged tree equals the head tree', async (t) => {
  const { repo, input, base } = await fixture(t);
  git(repo, 'checkout', '-q', 'topic');
  const head = await commit(repo, { 'shared.txt': 's\n' });
  const divergent = await diverge(repo, { 'shared.txt': 's\n' });
  git(repo, 'checkout', '-q', '-b', 'ahead', head);
  const containing = await commit(repo, {});
  for (const trunk of [divergent, containing]) {
    await withCandidate({ ...input, baseSha: base, headSha: head, trunkSha: trunk }, async (c) => {
      assert.equal(c.candidateSha, head);
      assert.equal(c.candidateTreeSha, git(repo, 'rev-parse', `${head}^{tree}`));
      assert.equal(git(c.repoRoot, 'rev-parse', 'HEAD'), head);
    });
  }
});

function commitNames(repo: string, parent: string, names: readonly Buffer[]): string {
  const blob = git(repo, 'rev-parse', `${parent}:a.txt`);
  const entries = [Buffer.from('a.txt'), ...names].map((name) => Buffer.concat([Buffer.from(`100644 blob ${blob}\t`), name, Buffer.from([0])]));
  const tree = execFileSync('git', ['mktree', '-z'], { cwd: repo, input: Buffer.concat(entries), encoding: 'utf8' }).trim();
  return git(repo, 'commit-tree', tree, '-p', parent, '-m', 'names');
}

test('rejects a changed path that is not valid UTF-8 without calling use', async (t) => {
  const { repo, cache, input, base } = await fixture(t);
  const names = [0xfe, 0xff].map((byte) => Buffer.concat([Buffer.from('legacy-'), Buffer.from([byte])]));
  const head = commitNames(repo, base, names);
  const before = await snapshot(repo);
  await rejectsWithoutUse({ ...input, headSha: head }, /not valid UTF-8/);
  assert.deepEqual(await leftovers(cache), []);
  assert.equal(await snapshot(repo), before);
});

test('preserves unusual valid path names exactly', async (t) => {
  const { repo, input, base } = await fixture(t);
  for (const names of [['\uFEFFleading-bom'], ['\n', ' ', ' padded ', 'line\nbreak', 'replacement-\uFFFD']]) {
    const head = commitNames(repo, base, names.map((name) => Buffer.from(name)));
    await withCandidate({ ...input, headSha: head }, async (c) => {
      assert.deepEqual(c.changedPaths, [...names].sort());
    });
  }
});

test('keeps global hooks away from Git run by the callback', async (t) => {
  const { root, repo, input } = await fixture(t);
  const hooks = join(root, 'hooks');
  const marker = join(root, 'hook-ran');
  await mkdir(hooks);
  await writeFile(join(hooks, 'reference-transaction'), `#!/bin/sh\ntouch '${marker}'\n`, { mode: 0o755 });
  const globalConfig = join(root, 'gitconfig');
  await writeFile(globalConfig, `[core]\n\thooksPath = ${hooks}\n`);
  const sourceConfig = await readFile(join(repo, '.git', 'config'), 'utf8');
  const saved = process.env['GIT_CONFIG_GLOBAL'];
  process.env['GIT_CONFIG_GLOBAL'] = globalConfig;
  try {
    await withCandidate(input, async (c) => { git(c.repoRoot, 'update-ref', 'refs/heads/probe', c.candidateSha); });
    assert.equal(existsSync(marker), false);
    git(repo, 'update-ref', 'refs/heads/probe', input.headSha);
    assert.equal(existsSync(marker), true);
  } finally {
    if (saved === undefined) delete process.env['GIT_CONFIG_GLOBAL'];
    else process.env['GIT_CONFIG_GLOBAL'] = saved;
  }
  assert.equal(await readFile(join(repo, '.git', 'config'), 'utf8'), sourceConfig);
  assert.equal(await readFile(globalConfig, 'utf8'), `[core]\n\thooksPath = ${hooks}\n`);
});

for (const name of ['line\nbreak', 'carriage\rreturn', 'back\\slash\\n', '"quoted"', 'spaced dir ', 'ユニコード']) {
  test(`reads source objects from a checkout path containing ${JSON.stringify(name)}`, async (t) => {
    const { root, repo, input, base, head } = await fixture(t);
    const renamed = join(root, name);
    await rename(repo, renamed);
    const linked = join(root, `linked ${name}`);
    git(renamed, 'worktree', 'add', '-q', '--detach', linked, head);
    const local = await commit(linked, { 'local.txt': 'l\n' });
    for (const repoRoot of [renamed, linked]) {
      await withCandidate({ ...input, repoRoot, headSha: local }, async (c) => {
        assert.equal(git(c.repoRoot, 'rev-parse', 'HEAD'), local);
        assert.equal(git(c.repoRoot, 'cat-file', 'blob', `${base}:a.txt`), 'a');
        git(c.repoRoot, 'fsck', '--connectivity-only');
      });
    }
    await rejectsWithoutUse({ ...input, repoRoot: renamed, headSha: '0'.repeat(base.length) }, /commit/);
    assert.equal(git(renamed, 'status', '--porcelain'), '');
  });
}
