import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { test } from 'node:test';
import { initCommittedGitRepo, runCliInProcess } from './cli-test-runner.test.fixture.js';
import { formatArchitectureAuditText } from './core/architecture-audit-text.js';
import { parseArchitecturePolicy } from './core/architecture-policy.js';
import { tryCommitAllLooseSync } from './core/git.js';
import { withAmbientEnv } from './core/signing-env.js';
import { runArchitectureAudit } from './runners/architecture.js';

const isolatedGitEnv: NodeJS.ProcessEnv = {
  PATH: `${dirname(process.execPath)}${delimiter}/usr/bin${delimiter}/bin`,
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_ATTR_NOSYSTEM: '1',
};

async function invoke(cwd: string, ...args: string[]) {
  const result = await runCliInProcess(['audit-architecture', '--cwd', cwd, ...args], { cwd, env: isolatedGitEnv });
  return { code: result.code, stdout: result.stdout.trimEnd(), stderr: result.stderr.trimEnd() };
}

function snapshotRepoState(repo: string): readonly string[] {
  const out: string[] = [
    `HEAD:${readFileSync(join(repo, '.git', 'HEAD'), 'utf8')}`,
    `INDEX:${existsSync(join(repo, '.git', 'index')) ? readFileSync(join(repo, '.git', 'index')).toString('base64') : ''}`,
  ];
  for (const rel of readdirSync(repo, { recursive: true }).map(String).sort()) {
    if (rel === '.git' || rel.startsWith('.git/') || rel.startsWith('.git\\')) continue;
    const full = join(repo, rel);
    const st = statSync(full);
    out.push(st.isFile() ? `${rel}:${readFileSync(full, 'utf8')}` : `${rel}/`);
  }
  return out;
}

test('audit-architecture audits committed revisions and validates its inputs', async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'svega-cli-architecture-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, 'repo');
  const subdir = join(repo, 'nested');
  const policyPath = join(root, 'policy.json');
  initCommittedGitRepo(repo, { 'ui/.keep': '', 'db/.keep': '', 'nested/.keep': '' }, 'Initial commit');
  const commit = (message: string): string => {
    const sha = withAmbientEnv(isolatedGitEnv, () => tryCommitAllLooseSync(repo, { message }));
    assert.ok(sha !== undefined);
    return sha;
  };
  writeFileSync(join(repo, 'ui', 'a.ts'), 'export const value = 1;\n');
  writeFileSync(join(repo, 'db', 'b.ts'), 'export const value = 2;\n');
  const clean = commit('Clean architecture');
  writeFileSync(join(repo, 'ui', 'a.ts'), "import '../db/b.js';\nexport const value = 1;\n");
  const forbidden = commit('Add forbidden import');
  writeFileSync(join(repo, 'ui', 'a.ts'), 'export const value = 1;\n');
  const removed = commit('Remove forbidden import');
  writeFileSync(policyPath, JSON.stringify({
    modules: [
      { id: 'ui', root: 'ui', allow: [] },
      { id: 'db', root: 'db', allow: [] },
    ],
    retired: [],
  }));
  const policy = parseArchitecturePolicy(JSON.parse(readFileSync(policyPath, 'utf8')) as unknown);
  const common = ['--policy', '../../policy.json'];
  const help = await invoke(subdir, '--help');
  assert.equal(help.code, 0, help.stderr);
  assert.match(help.stdout, /Usage: svega audit-architecture --policy <json-file> --base <rev> \[--head <rev>\]/);

  const cleanResult = await invoke(subdir, ...common, '--base', clean, '--head', clean);
  assert.equal(cleanResult.code, 0, cleanResult.stderr);
  assert.match(cleanResult.stdout, /^Architecture audit: pass/);

  const introduced = await invoke(subdir, ...common, '--base', clean, '--head', forbidden);
  assert.equal(introduced.code, 1);
  assert.match(introduced.stdout, /Architecture audit: fail/);
  assert.match(introduced.stdout, /blocking architecture\/forbidden-edge/);

  const grandfathered = await invoke(subdir, ...common, '--base', forbidden, '--head', forbidden);
  assert.equal(grandfathered.code, 0, grandfathered.stderr);
  assert.match(grandfathered.stdout, /grandfathered architecture\/forbidden-edge/);

  const removal = await invoke(subdir, ...common, '--base', forbidden, '--head', removed);
  assert.equal(removal.code, 0, removal.stderr);
  assert.match(removal.stdout, /^Architecture audit: pass/);

  writeFileSync(join(repo, 'ui', 'dirty.ts'), 'export const dirty = true;\n');
  const before = snapshotRepoState(repo);
  const json = await invoke(subdir, ...common, '--base', clean, '--json');
  assert.equal(json.code, 0, json.stderr);
  assert.deepEqual(JSON.parse(json.stdout) as unknown, await withAmbientEnv(isolatedGitEnv, () => runArchitectureAudit({
    repoRoot: repo,
    baseSha: clean,
    headSha: 'HEAD',
    policy,
  })));
  const text = await invoke(subdir, ...common, '--base', clean, '--head', removed);
  assert.equal(text.stdout, formatArchitectureAuditText(await withAmbientEnv(isolatedGitEnv, () => runArchitectureAudit({
    repoRoot: repo,
    baseSha: clean,
    headSha: removed,
    policy,
  }))));
  assert.deepEqual(snapshotRepoState(repo), before);

  for (const args of [
    [], ['--base', clean], [...common], [...common, '--base', ''], [...common, '--base', clean, '--head', ''],
    [...common, '--base', 'missing-revision'], [...common, '--base', clean, '--head', 'missing-revision'],
    [...common, '--base', clean, '--base', clean], [...common, '--policy', '../../policy.json', '--base', clean],
    [...common, '--base', clean, 'extra'],
  ]) {
    const failed = await invoke(subdir, ...args);
    assert.equal(failed.code, 1, args.join(' '));
    assert.equal(failed.stdout, '', args.join(' '));
    assert.notEqual(failed.stderr, '', args.join(' '));
  }

  const missingPolicyPath = join(root, 'missing-policy.json');
  const missingPolicy = await invoke(subdir, '--policy', '../../missing-policy.json', '--base', clean);
  assert.equal(missingPolicy.code, 1);
  assert.equal(missingPolicy.stdout, '');
  const missingPolicyDiagnostic = missingPolicy.stderr.includes(`Cannot read architecture policy ${missingPolicyPath}:`);

  writeFileSync(policyPath, '{malformed policy}');
  const malformed = await invoke(subdir, '--policy', '../../policy.json', '--base', clean);
  assert.equal(malformed.code, 1);
  assert.equal(malformed.stdout, '');
  const malformedPolicyDiagnostic = malformed.stderr.includes(`Cannot read architecture policy ${policyPath}:`);
  assert.equal(missingPolicyDiagnostic, true, missingPolicy.stderr);
  assert.equal(malformedPolicyDiagnostic, true, malformed.stderr);
  assert.doesNotMatch(malformed.stderr, /malformed policy|Unexpected token/);
});
