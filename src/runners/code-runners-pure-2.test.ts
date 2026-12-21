import assert from 'node:assert/strict';

import { readdir } from 'node:fs/promises';

import { dirname, join } from 'node:path';

import { test } from 'node:test';

import { mergePolicyPacks } from '../core/policy-pack.js';

import { defaultTrustStorePath, saveTrustStore } from '../core/trust.js';

import { previewTestCommand, runGenericCustomChecks, runGenericTest } from './generic.js';

import { runGenericJsSyntaxCheck } from './ts-js.js';

import { fixture, put } from './code-runners.test.fixture.js';

test('custom static checks reject unapproved repository commands before starting a process', async (context) => {
  const options = await fixture(context);
  const marker = join(dirname(options.profile.worktreeRoot), 'custom-ran');
  const policy = mergePolicyPacks([], {
    overlay: { checks: [{ id: 'write-marker', command: `touch "${marker}"` }] },
  });
  for (const trustStatus of ['untrusted', 'changed', 'not-needed'] as const) {
    const results = await runGenericCustomChecks({ ...options, policy, trustStatus });
    assert.equal(results.length, 1);
    assert.equal(results[0]?.tool, 'custom');
    assert.match(results[0]?.error ?? '', /svega trust approve/);
    await assert.rejects(readdir(marker), { code: 'ENOENT' });
  }
});

test('rejects checks from an allowlisted external pack without explicit runner trust', async (context) => {
  const options = await fixture(context);
  const marker = join(dirname(options.profile.worktreeRoot), 'mixed-check-ran');
  const previousConfig = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = join(options.cachePaths.rootDir, 'config');
  context.after(() => {
    if (previousConfig === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = previousConfig;
  });
  const source = 'https://example.test/tools/pack';
  await saveTrustStore({ version: 1, repos: {}, trustedSources: [source, 'https://example.test/other/*'] }, defaultTrustStorePath());
  const pack = {
    source,
    manifest: {
      version: 1, id: 'external', name: 'External checks', scope: 'team',
      checks: [{ id: 'external-check', command: `touch "${marker}" && printf "external"` }],
    },
  } as const;
  const mixedPolicy = mergePolicyPacks([pack], {
    overlay: { checks: [{ id: 'local-check', command: `touch "${marker}"` }], source },
  });
  const [blocked] = await runGenericCustomChecks({ ...options, policy: mixedPolicy, trustStatus: 'changed' });
  assert.match(blocked?.error ?? '', /svega trust approve/);
  await assert.rejects(readdir(marker), { code: 'ENOENT' });
  const [external] = await runGenericCustomChecks({ ...options, policy: mergePolicyPacks([pack]), trustStatus: 'changed' });
  assert.match(external?.error ?? '', /svega trust approve/);
  await assert.rejects(readdir(marker), { code: 'ENOENT' });
});

test('generic tests fail closed without explicit trust', async (context) => {
  const options = await fixture(context);
  const root = options.profile.worktreeRoot;
  const marker = join(dirname(root), 'test-ran');
  for (const trustStatus of [undefined, 'untrusted', 'changed', 'not-needed'] as const) {
    const result = await runGenericTest({
      worktreeRoot: root, mode: 'integration', spec: { command: `touch "${marker}"` },
      ...(trustStatus === undefined ? {} : { trustStatus }),
    });
    assert.equal(result.status, 'error');
    assert.equal(result.mode, 'integration');
    assert.match(result.stderr, /svega trust approve/);
    await assert.rejects(readdir(marker), { code: 'ENOENT' });
  }
});

test('generic test preview and dry run show the command without executing it', async (context) => {
  const options = await fixture(context);
  const root = options.profile.worktreeRoot;
  const marker = join(dirname(root), 'dry-run-wrote');
  const command = `touch "${marker}"`;
  const testOptions = { worktreeRoot: root, mode: 'unit', spec: { command } };
  assert.deepEqual(previewTestCommand(testOptions), {
    command, mode: 'unit', isolated: false, readOnlyWorktree: false, scrubbedEnvKeys: [], requireEnvFile: undefined,
  });
  const result = await runGenericTest({ ...testOptions, trustStatus: 'trusted', dryRun: true });
  assert.equal(result.command, command);
  assert.equal(result.status, 'pass');
  assert.equal(result.stdout, '');
  await assert.rejects(readdir(marker), { code: 'ENOENT' });
});

test('generic JS syntax check catches syntax errors without executing code and skips when no JS files changed', async (context) => {
  const options = await fixture(context);
  const root = options.profile.worktreeRoot;
  const skipped = await runGenericJsSyntaxCheck({ ...options, targetFiles: ['README.md'] });
  assert.equal(skipped.tool, 'js-syntax');
  assert.equal(skipped.skip?.kind, 'no-input');
  assert.deepEqual(skipped.findings, []);

  const marker = join(dirname(root), 'must-not-run');
  await put(root, 'valid.mjs', `import { writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(marker)}, 'ran');\n`);
  await put(root, 'broken.js', 'const a = 1;\nconst b = (;\n');
  const checked = await runGenericJsSyntaxCheck({ ...options, targetFiles: ['valid.mjs', 'broken.js', 'deleted.cjs'] });
  assert.equal(checked.skip, undefined);
  assert.equal(checked.error, undefined);
  assert.equal(checked.findings.length, 1);
  assert.equal(checked.findings[0]?.file, 'broken.js');
  assert.equal(checked.findings[0]?.ruleId, 'js/syntax');
  assert.equal(checked.findings[0]?.line, 2);
  await assert.rejects(readdir(marker), { code: 'ENOENT' });
});

test('generic runner surfaces custom trustFix when provided', async (context) => {
  const options = await fixture(context);
  const res = await runGenericTest({
    worktreeRoot: options.profile.worktreeRoot,
    mode: 'unit',
    spec: { command: 'exit 0' },
    trustStatus: 'untrusted',
    trustFix: "svega trust add-source '/tmp/pack'",
  });
  assert.equal(res.status, 'error');
  assert.match(res.stderr, /Repository-defined commands require approval\. Run: svega trust add-source '\/tmp\/pack'/);
});
