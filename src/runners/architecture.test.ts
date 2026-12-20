import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { deflateSync } from 'node:zlib';
import { ensureDir, resolveCacheRoot } from '../core/cache.js';
import { parseArchitecturePolicy } from '../core/architecture-policy.js';
import { tryExecGitSyncInProcess } from '../core/git.js';
import { withAmbientEnv } from '../core/signing-env.js';
import { runArchitectureAudit } from './architecture.js';

const policyInput = {
  modules: [
    { id: 'core', root: 'src/core', allow: [] },
    { id: 'ui', root: 'src/ui', allow: ['core'] },
  ],
  retired: [{ module: 'core', export: 'oldFetch', replacement: 'fetchData' }],
};

const isolatedGitEnv = { GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_ATTR_NOSYSTEM: '1' } as const;

function git(cwd: string, ...args: string[]): string {
  const env = { ...process.env, ...isolatedGitEnv };
  const full = ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgSign=false', ...args];
  const fast = tryExecGitSyncInProcess(cwd, full, env);
  if (fast !== undefined) return fast.trim();
  return execFileSync('git', full, {
    cwd, encoding: 'utf8', env, stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function commit(root: string, files: Record<string, string>, message: string): string {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  const keys = Object.keys(files);
  git(root, 'add', ...(keys.length > 0 && keys.length <= 8 ? keys : ['-A']));
  git(root, 'commit', '-q', '-m', message);
  return git(root, 'rev-parse', 'HEAD');
}

const audit = (arg: Parameters<typeof runArchitectureAudit>[0]) =>
  withAmbientEnv({ ...process.env, ...isolatedGitEnv }, () => runArchitectureAudit(arg));

async function repo(t: TestContext): Promise<string> {
  const cacheRoot = resolveCacheRoot();
  await ensureDir(cacheRoot);
  const root = mkdtempSync(join(cacheRoot, 'architecture-audit-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  git(root, 'init', '-q', '-b', 'main');
  return root;
}

const coreFiles = {
  'src/core/data.ts': 'export function fetchData(): number { return 1; }\nexport function oldFetch(): number { return 1; }\n',
  'src/ui/view.ts': "import { fetchData } from '../core/data.js';\nexport const view = fetchData();\n",
};

test('audit blocks edges and retired imports introduced between real git commits and passes the nearest valid head', async (t) => {
  const root = await repo(t);
  const policy = parseArchitecturePolicy(policyInput);
  const baseSha = commit(root, coreFiles, 'base');
  const before = readdirSync(root).sort();

  const invalidSha = commit(root, {
    'src/core/leak.ts': "import { view } from '../ui/view.js';\nexport const leak = view;\n",
    'src/ui/legacy.ts': "import { oldFetch as load } from '../core/data.js';\nexport const legacy = load();\n",
  }, 'invalid');
  const invalid = await audit({ repoRoot: root, baseSha, headSha: invalidSha, policy });
  assert.equal(invalid.status, 'fail');
  assert.deepEqual(invalid.blocking.map((finding) => [finding.ruleId, finding.file, finding.line]), [
    ['architecture/forbidden-edge', 'src/core/leak.ts', 1],
    ['architecture/retired-import', 'src/ui/legacy.ts', 1],
  ]);
  assert.deepEqual(invalid.migrationPreview.map((edit) => [edit.file, edit.oldText, edit.newText]), [
    ['src/ui/legacy.ts', 'oldFetch as load', 'fetchData as load'],
  ]);
  assert.deepEqual(invalid.modules.map((entry) => [entry.id, entry.dependsOn]), [['core', ['ui']], ['ui', ['core']]]);

  const validSha = commit(root, {
    'src/core/leak.ts': 'export const leak = 1;\n',
    'src/ui/legacy.ts': "import { fetchData as load } from '../core/data.js';\nexport const legacy = load();\n",
  }, 'nearest valid');
  const valid = await audit({ repoRoot: root, baseSha, headSha: validSha, policy });
  assert.equal(valid.status, 'pass');
  assert.deepEqual(valid.blocking, []);
  assert.deepEqual(readdirSync(root).sort(), before);
  assert.equal(git(root, 'status', '--porcelain'), '');
});

test('audit ratchets: violations already present at base do not block', async (t) => {
  const root = await repo(t);
  const policy = parseArchitecturePolicy(policyInput);
  const baseSha = commit(root, {
    ...coreFiles,
    'src/core/leak.ts': "import { view } from '../ui/view.js';\nexport const leak = view;\n",
  }, 'base with violation');
  const headSha = commit(root, { 'src/core/other.ts': 'export const other = 2;\n' }, 'unrelated');
  const result = await audit({ repoRoot: root, baseSha, headSha, policy });
  assert.equal(result.status, 'pass');
  assert.equal(result.findings.length, 1);
  assert.equal(result.findings[0]?.introduced, false);
});

function writeGitObject(root: string, type: 'blob' | 'tree' | 'commit', body: Buffer): Buffer {
  const payload = Buffer.concat([Buffer.from(`${type} ${body.length}\0`, 'latin1'), body]);
  const oid = createHash('sha1').update(payload).digest();
  const hex = oid.toString('hex');
  const dir = join(root, '.git', 'objects', hex.slice(0, 2));
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, hex.slice(2)), deflateSync(payload));
  return oid;
}

function commitWithVirtualCoreLarge(root: string, parentSha: string, largeSource: string): string {
  const treeEntry = (mode: string, name: string, oid: Buffer): Buffer =>
    Buffer.concat([Buffer.from(`${mode} ${name}\0`, 'utf8'), oid]);
  const dataOid = writeGitObject(root, 'blob', Buffer.from(coreFiles['src/core/data.ts'], 'utf8'));
  const largeOid = writeGitObject(root, 'blob', Buffer.from(largeSource, 'utf8'));
  const viewOid = writeGitObject(root, 'blob', Buffer.from(coreFiles['src/ui/view.ts'], 'utf8'));
  const coreTree = writeGitObject(root, 'tree', Buffer.concat([
    treeEntry('100644', 'data.ts', dataOid),
    treeEntry('100644', 'large.ts', largeOid),
  ]));
  const uiTree = writeGitObject(root, 'tree', treeEntry('100644', 'view.ts', viewOid));
  const srcTree = writeGitObject(root, 'tree', Buffer.concat([
    treeEntry('40000', 'core', coreTree),
    treeEntry('40000', 'ui', uiTree),
  ]));
  const rootTree = writeGitObject(root, 'tree', treeEntry('40000', 'src', srcTree));
  const commitBody = Buffer.from(
    `tree ${rootTree.toString('hex')}\nparent ${parentSha}\nauthor t <t@example.com> 1700000000 +0000\ncommitter t <t@example.com> 1700000000 +0000\n\nlarge\n`,
    'utf8',
  );
  return writeGitObject(root, 'commit', commitBody).toString('hex');
}

test('audit analyzes a tracked source one byte past 1 MiB like one at 1 MiB', async (t) => {
  const root = await repo(t);
  const policy = parseArchitecturePolicy(policyInput);
  const baseSha = commit(root, coreFiles, 'base');
  const forbidden = "export { view } from '../ui/view.js';\n";

  for (const bytes of [1024 * 1024, 1024 * 1024 + 1]) {
    const headSha = commitWithVirtualCoreLarge(root, baseSha, forbidden + ' '.repeat(bytes - forbidden.length));
    const result = await audit({ repoRoot: root, baseSha, headSha, policy });
    assert.equal(result.status, 'fail', `${bytes} bytes`);
    assert.deepEqual(result.blocking.map((finding) => finding.ruleId), ['architecture/forbidden-edge'], `${bytes} bytes`);
  }
});

test('a tracked declaration file is a dependency target under TypeScript extension substitution', async (t) => {
  const root = await repo(t);
  const policy = parseArchitecturePolicy(policyInput);
  const declaration = 'export type Mode = string;\n';
  const uses = (specifier: string): string => `import type { Mode } from '${specifier}';\nexport type Local = Mode;\n`;
  const baseSha = commit(root, {
    'src/ui/a.d.ts': declaration,
    'src/ui/b.d.mts': declaration,
    'src/ui/c.d.cts': declaration,
    'src/ui/d/index.d.ts': declaration,
    'src/core/a.d.ts': declaration,
  }, 'declarations');
  const headSha = commit(root, {
    'src/core/js.ts': uses('../ui/a.js'),
    'src/core/mjs.ts': uses('../ui/b.mjs'),
    'src/core/cjs.ts': uses('../ui/c.cjs'),
    'src/core/bare.ts': uses('../ui/a'),
    'src/core/directory.ts': uses('../ui/d'),
    'src/ui/permitted.ts': uses('../core/a.js'),
  }, 'imports');

  const result = await audit({ repoRoot: root, baseSha, headSha, policy });
  assert.deepEqual(result.blocking.map((finding) => [finding.ruleId, finding.file]), [
    ['architecture/forbidden-edge', 'src/core/bare.ts'],
    ['architecture/forbidden-edge', 'src/core/cjs.ts'],
    ['architecture/forbidden-edge', 'src/core/directory.ts'],
    ['architecture/forbidden-edge', 'src/core/js.ts'],
    ['architecture/forbidden-edge', 'src/core/mjs.ts'],
  ]);
});

test('an invalid base or head revision is reported under its own label', async (t) => {
  const root = await repo(t);
  const policy = parseArchitecturePolicy(policyInput);
  const sha = commit(root, coreFiles, 'base');
  const missing = 'no-such-revision';

  await assert.rejects(
    audit({ repoRoot: root, baseSha: missing, headSha: sha, policy }),
    (error: Error) => error.message === `Invalid --base revision "${missing}"`,
  );
  await assert.rejects(
    audit({ repoRoot: root, baseSha: sha, headSha: missing, policy }),
    (error: Error) => error.message === `Invalid --head revision "${missing}"`,
  );
  await assert.rejects(
    audit({ repoRoot: root, baseSha: '-n', headSha: sha, policy }),
    (error: Error) => error.message === 'Invalid --base revision "-n"',
  );
});

test('the checked-out tree and index cannot affect either snapshot', async (t) => {
  const root = await repo(t);
  const policy = parseArchitecturePolicy(policyInput);
  const baseSha = commit(root, coreFiles, 'base');
  const headSha = commit(root, { 'src/ui/extra.ts': 'export const extra = 1;\n' }, 'head');
  commit(root, {
    'src/core/leak.ts': "import { view } from '../ui/view.js';\nexport const leak = view;\n",
  }, 'checked out commit with a violation');
  writeFileSync(join(root, 'src/core/data.ts'), "import { view } from '../ui/view.js';\nexport const dirty = view;\n");
  writeFileSync(join(root, 'src/core/untracked.ts'), "import { view } from '../ui/view.js';\nexport const untracked = view;\n");
  git(root, 'add', 'src/core/untracked.ts');
  const dirtyState = [git(root, 'status', '--porcelain', '--untracked-files=all'), readFileSync(join(root, 'src/core/data.ts'), 'utf8')];

  const result = await audit({ repoRoot: root, baseSha, headSha, policy });
  assert.equal(result.status, 'pass');
  assert.deepEqual(result.blocking, []);
  assert.deepEqual(result.findings, []);
  assert.equal(result.baseSha, baseSha);
  assert.equal(result.headSha, headSha);
  assert.equal(result.sourceFiles, 3);
  assert.deepEqual([git(root, 'status', '--porcelain', '--untracked-files=all'), readFileSync(join(root, 'src/core/data.ts'), 'utf8')], dirtyState);
});
