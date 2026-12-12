import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('./cli.js', import.meta.url));

const policy = {
  modules: [
    { id: 'core', root: 'src/core', allow: [] },
    { id: 'ui', root: 'src/ui', allow: ['core'] },
  ],
  retired: [],
};

function sandbox(t: test.TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'svega-audit-cli-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const work = join(root, 'repo');
  mkdirSync(work);
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: join(root, 'home'),
    XDG_CONFIG_HOME: join(root, 'config'),
    XDG_CACHE_HOME: join(root, 'xdg-cache'),
    SVEGA_CACHE_DIR: join(root, 'cache'),
  };
  const git = (...args: string[]) => execFileSync('git',
    ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd: work, env, encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main');
  const commit = (files: Record<string, string>) => {
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(work, path)), { recursive: true });
      writeFileSync(join(work, path), text);
    }
    git('add', '-A');
    git('commit', '-q', '-m', 'change');
    return git('rev-parse', 'HEAD');
  };
  const policyPath = join(root, 'architecture.json');
  writeFileSync(policyPath, JSON.stringify(policy));
  const audit = (...args: string[]) => {
    const { status, stdout, stderr } = spawnSync(process.execPath, [cli, 'audit-architecture', ...args],
      { cwd: work, env, encoding: 'utf8' });
    return { code: status, stdout, stderr };
  };
  return { git, commit, policyPath, audit };
}

const existing = {
  'src/core/data.ts': "import { label } from '../ui/label.js';\nexport const data = label;\n",
  'src/ui/label.ts': "export const label = 'data';\n",
};

test('audit-architecture passes allowed and grandfathered edges and fails a new forbidden edge', (t) => {
  const { git, commit, policyPath, audit } = sandbox(t);
  const base = commit(existing);
  const allowed = commit({ 'src/ui/view.ts': "import { data } from '../core/data.js';\nexport const view = data;\n" });

  const passing = audit('--policy', policyPath, '--base', base, '--json');
  assert.equal(passing.code, 0, passing.stderr);
  const passed = JSON.parse(passing.stdout);
  assert.equal(passed.status, 'pass');
  assert.equal(passed.headSha, allowed);
  assert.equal(passed.findings.length, 1);
  assert.equal(passed.findings[0].introduced, false);
  assert.deepEqual(passed.blocking, []);

  const forbidden = commit({ 'src/core/more.ts': "import { label } from '../ui/label.js';\nexport const more = label;\n" });
  git('checkout', '-q', allowed);
  const failing = audit('--policy', policyPath, '--base', base, '--head', forbidden, '--json');
  assert.equal(failing.code, 1, failing.stderr);
  const failed = JSON.parse(failing.stdout);
  assert.deepEqual(Object.keys(failed).sort(), ['baseSha', 'blocking', 'findings', 'headSha', 'migrationPreview',
    'modules', 'proposals', 'sourceFiles', 'status']);
  assert.equal(failed.baseSha, base);
  assert.equal(failed.headSha, forbidden);
  assert.deepEqual(failed.blocking.map((finding: { file: string }) => finding.file), ['src/core/more.ts']);
  assert.equal(git('status', '--porcelain', '--ignored'), '');
  assert.equal(git('rev-parse', 'HEAD'), allowed);
});

test('audit-architecture names the unreadable policy or unknown revision', (t) => {
  const { commit, policyPath, audit } = sandbox(t);
  const base = commit(existing);
  const failsWith = (message: RegExp, ...args: string[]) => {
    const result = audit(...args, '--json');
    assert.equal(result.code, 1, result.stderr);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, message);
  };

  failsWith(/--policy is required/, '--base', base);
  failsWith(/--base is required/, '--policy', policyPath);
  failsWith(/Invalid --base revision "nope"/, '--policy', policyPath, '--base', 'nope');
  failsWith(/Invalid --head revision "gone"/, '--policy', policyPath, '--base', base, '--head', 'gone');
  failsWith(/Cannot read architecture policy .*missing\.json/, '--policy', 'missing.json', '--base', base);
  writeFileSync(policyPath, '{');
  failsWith(/Cannot read architecture policy .*architecture\.json/, '--policy', policyPath, '--base', base);
  writeFileSync(policyPath, '{"modules":[]}');
  failsWith(/Invalid architecture policy: policy\.retired must be an array/, '--policy', policyPath, '--base', base);
});

test('audit-architecture text summary shows modules, blocking paths, rules, proposals and remediation', (t) => {
  const { commit, policyPath, audit } = sandbox(t);
  const base = commit(existing);
  commit({ 'src/core/more.ts': "import { label } from '../ui/label.js';\nexport const more = label;\n" });

  const result = audit('--policy', policyPath, '--base', base);
  assert.equal(result.code, 1, result.stderr);
  assert.match(result.stdout, /^Architecture audit: fail \(1 blocking, 1 grandfathered\)$/m);
  assert.match(result.stdout, /^ {2}core \(src\/core\): 2 files, depends on ui$/m);
  assert.match(result.stdout, /^ {2}blocking architecture\/forbidden-edge src\/core\/more\.ts:1:\d+$/m);
  assert.match(result.stdout, /^ {2}grandfathered architecture\/forbidden-edge src\/core\/data\.ts:1:\d+$/m);
  assert.match(result.stdout, /Module "core" must not depend on module "ui"/);
  assert.match(result.stdout, /^ {4}Fix: Route the dependency through an allowed module/m);
  assert.match(result.stdout, /^ {2}unreferenced-export src\/core\/more\.ts:2:\d+$/m);
  assert.match(result.stdout, /^ {4}Suggestion: Drop the export keyword/m);
});
