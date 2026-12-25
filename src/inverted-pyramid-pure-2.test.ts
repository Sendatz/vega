import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { runCliInProcess } from './cli-test-runner.test.fixture.js';
import { resolveCachePaths } from './core/cache.js';
import { resolveOutcomeDir } from './core/outcome-trail.js';
import { computeWorktreeId } from './core/stack-detector.js';
import { previewLanding } from './inverted-pyramid-preview.test.fixture.js';
import { fixture, recordArgs } from './inverted-pyramid.test.fixture.js';

test('linked checkouts of the same policy and patch verify a shared verdict', async (t) => {
  const main = fixture(t);
  main.commit('.svega.json', JSON.stringify({
    tests: { unit: { command: 'cat "${packDir}/result.txt"' } },
    conventions: [{ id: 'result', path: 'result.txt', stage: 'any' }],
  }), 'Configure repository policy');
  main.git('switch', '-qc', 'topic');
  main.commit('result.txt', 'Verified result\n', 'Add result');
  const linked = main.checkout(join(main.root, 'linked-candidate'));
  main.git('worktree', 'add', '-q', '--detach', linked.cwd, 'HEAD');

  const record = await main.json(recordArgs('41'));
  assert.partialDeepStrictEqual(await linked.json(['verdict', 'check', '--pr', '41']), { valid: true });
  assert.partialDeepStrictEqual(await previewLanding(main, linked, '41'), { action: 'merge' });
  assert.ok(record && typeof record === 'object' && 'policyHash' in record && typeof record.policyHash === 'string');
  assert.partialDeepStrictEqual(await linked.json(recordArgs('42')), { policyHash: record.policyHash });
});

test('evolve mines mistakes and turns them into active pack rules without editing the target repo', async (t) => {
  const { root, cwd, env, git, cli, json, commit } = fixture(t);
  mkdirSync(join(cwd, 'migrations'));
  commit('migrations/schema.sql', 'SELECT 1;\n', 'Add schema');
  commit('migrations/schema.sql', 'SELECT 2;\n', 'Try first schema change');
  commit('migrations/schema.sql', 'SELECT 1;\n', 'Revert "Try first schema change"');
  commit('migrations/schema.sql', 'SELECT 3;\n', 'Try second schema change');
  commit('migrations/schema.sql', 'SELECT 1;\n', 'Revert "Try second schema change"');
  commit('migrations/schema.sql', 'SELECT 4;\n', 'fix: correct schema');
  commit('AGENTS.md', '- Do not edit `migrations/schema.sql`.\n- Do not add `@ts-nocheck`.\n', 'Document guard rules');
  const trail = resolveOutcomeDir(resolveCachePaths('generic', computeWorktreeId(realpathSync(cwd)), env));
  mkdirSync(trail, { recursive: true });
  writeFileSync(join(trail, 'trail.jsonl'), JSON.stringify({
    jobId: 'rejected-schema-change', status: 'rejected', summary: 'Rejected an unsafe schema edit', files: ['migrations/schema.sql'],
  }) + '\n');

  const id = 'evolve/protect/migrations';
  const mine = ['evolve', 'mine', '--lookback', '20', '--min-occurrences', '2'];
  assert.partialDeepStrictEqual(await json(mine), {
    scannedTrailEntries: 1,
    mistakeClasses: [{ id, count: 4, evidence: [
      { source: 'git-fix' }, { source: 'git-revert' }, { source: 'git-revert' }, { source: 'trail-reject' },
    ] }],
    proseAudit: [{ file: 'AGENTS.md', line: 2, alreadyEnforcedBy: 'svega suppression audit' }],
  });
  const markdown = await cli(...mine, '--format', 'markdown');
  assert.equal(markdown.status, 0, markdown.stderr);
  assert.match(markdown.stdout, /^# Evolve report/m);
  assert.match(markdown.stdout, /## Mistake classes/);

  const packDir = join(root, 'policy');
  const packPath = join(packDir, 'svega-pack.json');
  const manifest = JSON.stringify({ version: 1, id: 'evolved-policy', name: 'Evolved policy', scope: 'team' });
  mkdirSync(packDir);
  writeFileSync(packPath, manifest);
  await json(['pack', 'add', packDir]);
  const apply = ['evolve', 'apply', '--pack', '../policy', '--ids', id, '--lookback', '20', '--min-occurrences', '2'];
  const preview = await json([...apply, '--dry-run']);
  assert.partialDeepStrictEqual(preview, { dryRun: true, addedRuleIds: [id] });
  assert.doesNotMatch(JSON.stringify(preview), /repinRequired/);
  assert.equal(readFileSync(packPath, 'utf8'), manifest);
  assert.partialDeepStrictEqual(await json(apply), { dryRun: false, addedRuleIds: [id], repinRequired: true });
  const written = readFileSync(packPath, 'utf8');
  assert.partialDeepStrictEqual(JSON.parse(written), {
    guard: { protectedPaths: [{ id, pattern: 'migrations', enforce: 'locked' }] },
  });
  const reapplied = await json([...apply, '--pack', packPath]);
  assert.partialDeepStrictEqual(reapplied, { addedRuleIds: [] });
  assert.doesNotMatch(JSON.stringify(reapplied), /repinRequired/);
  assert.equal(readFileSync(packPath, 'utf8'), written);

  await json(['pack', 'sync', '--force']);
  assert.deepEqual(await json(['evolve', 'audit-prose']), [{
    file: 'AGENTS.md', line: 1, text: '- Do not edit `migrations/schema.sql`.', alreadyEnforcedBy: id,
  }, {
    file: 'AGENTS.md', line: 2, text: '- Do not add `@ts-nocheck`.', alreadyEnforcedBy: 'svega suppression audit',
  }]);
  const filePath = realpathSync(join(cwd, 'migrations/schema.sql'));
  const hook = await runCliInProcess(['--cwd', cwd, 'hook', 'claude', '--json'], {
    cwd, env, input: JSON.stringify({ cwd, tool_name: 'Write', tool_input: { file_path: filePath } }),
  });
  assert.equal(hook.status, 2, hook.stderr || hook.stdout);
  assert.partialDeepStrictEqual(JSON.parse(hook.stdout), { allow: false, verdict: { action: 'block', ruleId: id, locked: true } });
  assert.equal(git('status', '--porcelain'), '');
});
