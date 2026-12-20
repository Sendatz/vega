import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fixture, invoke } from './cli-pure.test.fixture.js';
import type { GithubRulesetConfig } from './core/review-proof.js';

test('check reports SKIP, Check setup Built-in checks only, Not gated, UI advisories, and Next on pack-less repos without tsconfig', async (t) => {
  const { cwd, home, git } = fixture(t);
  writeFileSync(join(cwd, 'package.json'), JSON.stringify({
    name: 'bare-node',
    devDependencies: { typescript: '^5.8.0' },
    scripts: { lint: 'eslint .', test: 'node --test' },
  }));
  writeFileSync(join(cwd, 'index.ts'), 'export const value = 1;\n');
  git('add', '.');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '-qm', 'initial');
  writeFileSync(join(cwd, 'styles.css'), 'body { color: red; }\n');

  const text = await invoke('check', '--cwd', cwd, '--home', home);
  assert.equal(text.code, 0, text.stderr);
  assert.doesNotMatch(text.stdout, /^\s+tsc PASS/m);
  assert.match(text.stdout, /tsc SKIP — no tsconfig\.json or jsconfig\.json/);
  assert.match(text.stdout, /Check setup\s+Built-in checks only/);
  assert.match(text.stdout, /Not gated: .*npm run lint/);
  assert.match(text.stdout, /Advisory: UI files changed \(styles\.css\); run svega test-ui to capture visual evidence/);
  assert.match(text.stdout, /Next: svega pack generate/);

  const json = await invoke('check', '--cwd', cwd, '--home', home, '--json');
  assert.equal(json.code, 0, json.stderr);
  const parsed = JSON.parse(json.stdout);
  assert.equal(parsed.status, 'pass');
  assert.equal(parsed.readiness.level, 'built-in-only');
  assert.equal(parsed.checks.find((c: { tool: string }) => c.tool === 'tsc')?.status, 'skip');
  assert.equal(parsed.advisories.length, 1);

  const ctx = await invoke('context', '--cwd', cwd, '--home', home, '--json');
  assert.equal(ctx.code, 0, ctx.stderr);
  const ctxParsed = JSON.parse(ctx.stdout);
  assert.equal(ctxParsed.readiness.level, 'built-in-only');
  assert.ok(typeof ctxParsed.readiness.next === 'string' && ctxParsed.readiness.next.length > 0);
  assert.ok(typeof ctxParsed.execution.spawn === 'string' && ctxParsed.execution.spawn.length > 0);
});

test('pr export-ruleset --json outputs a default-branch ruleset requiring one approval', async () => {
  const result = await invoke('pr', 'export-ruleset', '--json');
  assert.equal(result.code, 0, result.stderr);
  const config: GithubRulesetConfig = JSON.parse(result.stdout);
  assert.equal(config.name, 'vega-protected-main');
  assert.equal(config.target, 'branch');
  assert.deepEqual(config.conditions.ref_name.include, ['~DEFAULT_BRANCH']);
  const pullRequest = config.rules.find((rule) => rule.type === 'pull_request');
  assert.equal(pullRequest?.parameters.required_approving_review_count, 1);
  assert.equal(config.rules.some((rule) => rule.type === 'required_status_checks'), false);
});

test('pr export-ruleset applies name, branch, required check, and zero approvals', async () => {
  const result = await invoke('pr', 'export-ruleset', '--name', 'custom-main', '--branch', 'main',
    '--required-check', 'check (ubuntu-latest)', '--required-approvals', '0');
  assert.equal(result.code, 0, result.stderr);
  const config: GithubRulesetConfig = JSON.parse(result.stdout);
  assert.equal(config.name, 'custom-main');
  assert.deepEqual(config.conditions.ref_name.include, ['refs/heads/main']);
  const pullRequest = config.rules.find((rule) => rule.type === 'pull_request');
  assert.equal(pullRequest?.parameters.required_approving_review_count, 0);
  const statusChecks = config.rules.find((rule) => rule.type === 'required_status_checks');
  assert.deepEqual(statusChecks?.parameters.required_status_checks, [{ context: 'check (ubuntu-latest)' }]);
});
