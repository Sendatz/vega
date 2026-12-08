import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { countLockedManifestRules, hasPackMatch, mergePolicyPacks, scaffoldPolicyPack } from './policy-pack.js';
import { repoIdentity } from './project-config.js';
import { applyRatchet, buildGateReport } from './ratchet.js';
import {
  collectReadinessFacts, evaluateReadiness, inspectReadiness, normalizeCommand,
  scanWorkflowCommands, SETUP_NEXT_STEP, type ReadinessFacts,
} from './readiness.js';
import { formatGateReportText, uiChangeAdvisories } from './report.js';

async function tempDir(t: TestContext): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'svega-readiness-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test('normalizeCommand collapses whitespace and normalizes pm test', () => {
  assert.equal(normalizeCommand('  npm   test  '), 'npm run test');
  assert.equal(normalizeCommand('pnpm test --watch'), 'pnpm run test --watch');
  assert.equal(normalizeCommand('yarn   run   lint'), 'yarn run lint');
  assert.equal(normalizeCommand('bun test'), 'bun run test');
  assert.equal(normalizeCommand('npx   eslint   .'), 'npx eslint .');
});

test('scanWorkflowCommands parses single-line, block, chained, prefixed, and multi-job CI commands', () => {
  const workflow = `
name: CI
on: [push]
jobs:
  lint:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - run: npm ci
      - run: "CI=1 npm run lint && npx eslint ."
      - run: |
          # ignored comment
          echo \${{ github.sha }}
          npm run build
          uv run pytest -q; cargo clippy
  verify:
    runs-on: ubuntu-latest
    steps:
      - run: >
          NODE_ENV=test pnpm test
          make check
      - run: poetry run mypy src
      - run: go vet ./...
      - run: terraform validate
      - run: flutter analyze
`;
  const commands = scanWorkflowCommands(workflow, 'ci.yml');
  assert.deepEqual(commands, [
    { id: 'ci:lint', command: 'npm run lint', from: '.github/workflows/ci.yml#jobs.lint' },
    { id: 'ci:lint#2', command: 'npx eslint .', from: '.github/workflows/ci.yml#jobs.lint' },
    { id: 'ci:lint#3', command: 'pytest -q', from: '.github/workflows/ci.yml#jobs.lint' },
    { id: 'ci:lint#4', command: 'cargo clippy', from: '.github/workflows/ci.yml#jobs.lint' },
    { id: 'ci:verify', command: 'pnpm test', from: '.github/workflows/ci.yml#jobs.verify' },
    { id: 'ci:verify#2', command: 'make check', from: '.github/workflows/ci.yml#jobs.verify' },
    { id: 'ci:verify#3', command: 'mypy src', from: '.github/workflows/ci.yml#jobs.verify' },
    { id: 'ci:verify#4', command: 'go vet ./...', from: '.github/workflows/ci.yml#jobs.verify' },
    { id: 'ci:verify#5', command: 'terraform validate', from: '.github/workflows/ci.yml#jobs.verify' },
    { id: 'ci:verify#6', command: 'flutter analyze', from: '.github/workflows/ci.yml#jobs.verify' },
  ]);
});

test('evaluateReadiness distinguishes built-in-only, custom-configured, shared-rules-locked, guard-only packs, gap order, and absent next', () => {
  const baseFacts: ReadinessFacts = {
    builtins: [{ tool: 'tsc' }, { tool: 'policy' }, { tool: 'suppression' }],
    executables: [],
    packs: [],
    detected: [],
    scripts: {},
  };

  const builtInOnly = evaluateReadiness(baseFacts);
  assert.equal(builtInOnly.level, 'built-in-only');
  assert.deepEqual(builtInOnly.gate.effective, ['tsc', 'policy', 'suppression']);
  assert.equal(builtInOnly.gaps[0]?.id, 'no-project-checks');
  assert.equal(builtInOnly.next, SETUP_NEXT_STEP);

  const guardOnly = evaluateReadiness({
    ...baseFacts,
    packs: [{ id: 'org-guard', layer: 'org', hasMatch: true, lockedRules: 2 }],
  });
  assert.equal(guardOnly.level, 'built-in-only');

  const customConfigured = evaluateReadiness({
    ...baseFacts,
    executables: [
      { kind: 'check', id: 'lint', commands: ['npm run lint'], layer: 'project', packId: 'acme', trusted: true },
      { kind: 'test', id: 'unit', commands: ['npm test'], layer: 'project', packId: 'acme', trusted: true },
    ],
    packs: [{ id: 'acme', layer: 'project', hasMatch: true, lockedRules: 0 }],
    detected: [
      { id: 'lint', command: 'npm run lint', from: 'package.json#scripts.lint' },
      { id: 'test', command: 'npm run test', from: 'package.json#scripts.test' },
    ],
  });
  assert.equal(customConfigured.level, 'custom-configured');
  assert.deepEqual(customConfigured.gate.effective, ['tsc', 'policy', 'suppression', 'lint', 'test:unit']);
  assert.deepEqual(customConfigured.gate.ungated, []);
  assert.deepEqual(customConfigured.gaps, []);
  assert.equal('next' in customConfigured, false);

  const orgManifest = {
    version: 1 as const,
    id: 'acme-org',
    name: 'Acme Org',
    scope: 'org' as const,
    guard: {
      protectedPaths: [{ id: 'lock-ci', pattern: '.github/**', reason: 'CI', suggestedCommand: 'git status', enforce: 'locked' as const }],
    },
    checks: [{ id: 'lint', command: 'npm run lint', enforce: 'locked' as const }],
  };
  const merged = mergePolicyPacks([{ manifest: orgManifest, source: 'file:/org' }]);
  const lockedCount = countLockedManifestRules(orgManifest);
  assert.equal(lockedCount, 2);
  assert.ok(merged.lockedRuleIds.includes('lock-ci'));
  assert.ok(merged.lockedRuleIds.includes('lint'));

  const sharedLocked = evaluateReadiness({
    ...baseFacts,
    executables: [{ kind: 'check', id: 'lint', commands: ['npm run lint'], layer: 'org', packId: 'acme-org', trusted: true }],
    packs: [{ id: 'acme-org', layer: 'org', hasMatch: true, lockedRules: lockedCount }],
  });
  assert.equal(sharedLocked.level, 'shared-rules-locked');

  const orderedGaps = evaluateReadiness({
    builtins: [
      { tool: 'tsc', skip: { kind: 'no-input', reason: 'no tsconfig' } },
      { tool: 'policy', skip: { kind: 'disabled', reason: 'policy preset is off' } },
      { tool: 'suppression' },
    ],
    executables: [
      { kind: 'check', id: 'blocked', commands: ['npm run lint'], layer: 'project', packId: 'p', trusted: false, fix: 'svega trust add-source /p' },
      { kind: 'check', id: 'bad-ratchet', commands: ['npm run fmt'], layer: 'project', packId: 'p', trusted: true, ratchetMode: 'diff-lines' },
    ],
    packs: [{ id: 'p', layer: 'project', hasMatch: false, lockedRules: 0 }],
    detected: [{ id: 'test', command: 'npm run test', from: 'package.json#scripts.test' }],
    scripts: {},
  });
  assert.deepEqual(
    orderedGaps.gaps.map(({ id }) => id),
    ['checks-untrusted', 'unscoped-project-pack', 'vacuous-check', 'vacuous-check', 'ungated-commands'],
  );
  assert.equal(orderedGaps.next, 'svega trust add-source /p');
});

test('evaluateReadiness closes transitive npm script gating up to depth 3 and treats active tsc as gating typecheck', () => {
  const report = evaluateReadiness({
    builtins: [{ tool: 'tsc' }, { tool: 'policy' }, { tool: 'suppression' }],
    executables: [
      { kind: 'check', id: 'all', commands: ['npm run check'], layer: 'project', packId: 'p', trusted: true },
    ],
    packs: [{ id: 'p', layer: 'project', hasMatch: true, lockedRules: 0 }],
    detected: [
      { id: 'lint', command: 'npm run lint', from: 'package.json#scripts.lint' },
      { id: 'test', command: 'npm run test', from: 'package.json#scripts.test' },
      { id: 'typecheck', command: 'npm run typecheck', from: 'package.json#scripts.typecheck' },
      { id: 'ci:e2e', command: 'npx playwright test', from: '.github/workflows/ci.yml#jobs.e2e' },
    ],
    scripts: {
      check: 'npm run lint && npm run test',
      lint: 'eslint .',
      test: 'vitest run',
      typecheck: 'tsc --noEmit',
    },
  });
  assert.deepEqual(report.gate.ungated.map(({ id }) => id), ['ci:e2e']);
});

test('evaluateReadiness flags exit-code checks with diff ratchetMode as misconfigured', () => {
  const misconfigured = evaluateReadiness({
    builtins: [{ tool: 'suppression' }],
    executables: [
      { kind: 'check', id: 'lint', commands: ['npm run lint'], layer: 'project', packId: 'p', trusted: true, ratchetMode: 'diff-lines' },
      { kind: 'check', id: 'ok-lint', commands: ['npm run fmt'], layer: 'project', packId: 'p', trusted: true },
    ],
    packs: [{ id: 'p', layer: 'project', hasMatch: true, lockedRules: 0 }],
    detected: [],
    scripts: {},
  });
  assert.deepEqual(misconfigured.gate.effective, ['suppression', 'ok-lint']);
  assert.equal(misconfigured.gate.vacuous.length, 1);
  assert.equal(misconfigured.gate.vacuous[0]?.id, 'lint');
  assert.equal(misconfigured.gate.vacuous[0]?.kind, 'misconfigured');
  assert.match(misconfigured.gaps[0]?.fix ?? '', /Remove ratchetMode from check lint/);
});

test('collectReadinessFacts probes tsconfig, package scripts, CI workflows, and generic js-syntax', async (t) => {
  const dir = await tempDir(t);
  await writeFile(join(dir, 'package.json'), JSON.stringify({
    name: 'sample',
    scripts: { lint: 'eslint .', test: 'node --test' },
  }));
  await mkdir(join(dir, '.github', 'workflows'), { recursive: true });
  await writeFile(join(dir, '.github', 'workflows', 'ci.yml'), `
jobs:
  build:
    steps:
      - run: npm run lint
      - run: npx playwright test
`);
  const nodeFacts = collectReadinessFacts({
    worktreeRoot: dir,
    stack: 'node-ts',
    workspaceRoots: [],
    policyPreset: 'standard',
    executables: [],
    packs: [],
  });
  assert.equal(nodeFacts.builtins[0]?.tool, 'tsc');
  assert.equal(nodeFacts.builtins[0]?.skip?.kind, 'no-input');
  assert.deepEqual(nodeFacts.detected, [
    { id: 'lint', command: 'npm run lint', from: 'package.json#scripts.lint' },
    { id: 'test', command: 'npm run test', from: 'package.json#scripts.test' },
    { id: 'ci:build#2', command: 'npx playwright test', from: '.github/workflows/ci.yml#jobs.build' },
  ]);

  await writeFile(join(dir, 'tsconfig.json'), '{}');
  const withTsConfig = inspectReadiness({
    worktreeRoot: dir,
    stack: 'node-ts',
    workspaceRoots: [],
    policyPreset: 'standard',
    executables: [],
    packs: [],
  });
  assert.deepEqual(withTsConfig.gate.vacuous, []);

  await writeFile(join(dir, 'app.js'), 'export const x = 1;\n');
  const genericSkipped = collectReadinessFacts({
    worktreeRoot: dir, stack: 'generic', workspaceRoots: [], policyPreset: 'standard', executables: [], packs: [], changedFiles: [],
  });
  assert.equal(genericSkipped.builtins[0]?.tool, 'js-syntax');
  assert.equal(genericSkipped.builtins[0]?.skip?.kind, 'no-input');

  const genericActive = collectReadinessFacts({
    worktreeRoot: dir, stack: 'generic', workspaceRoots: [], policyPreset: 'standard', executables: [], packs: [], changedFiles: ['app.js'],
  });
  assert.equal(genericActive.builtins[0]?.tool, 'js-syntax');
  assert.equal(genericActive.builtins[0]?.skip, undefined);
});

test('formatGateReportText renders SKIP, readiness header, Not gated, UI advisories, and Next', () => {
  const scope = { baseRef: 'HEAD', baseSha: '4f2c1d9', changedFiles: ['src/app.tsx', 'src/styles.css'], changedLines: new Map() };
  const skipped = applyRatchet({
    tool: 'tsc', mode: 'diff-files', durationMs: 0, findings: [], command: 'tsc --noEmit',
    skip: { kind: 'no-input', reason: 'no tsconfig.json or jsconfig.json at the repository or workspace roots, 0 files checked' },
  }, scope);
  assert.equal(skipped.status, 'skip');
  assert.ok(skipped.skip !== undefined);
  const report = buildGateReport({ stack: 'node-ts', worktreeRoot: '/work/acme-api', baseSha: '4f2c1d9' }, [skipped]);
  assert.equal(report.status, 'pass');
  const readiness = evaluateReadiness({
    builtins: [{ tool: 'tsc', skip: skipped.skip }, { tool: 'policy' }, { tool: 'suppression' }],
    executables: [],
    packs: [],
    detected: [{ id: 'lint', command: 'npm run lint', from: 'package.json#scripts.lint' }],
    scripts: {},
  });
  const advisories = uiChangeAdvisories(['src/app.tsx', 'src/styles.css']);
  assert.equal(advisories.length, 1);
  assert.deepEqual(uiChangeAdvisories(['src/server.ts']), []);

  const text = formatGateReportText(report, readiness, advisories);
  assert.match(text, /\[svega\] node-ts PASS \(0 ms\)/);
  assert.match(text, /  Check setup  Built-in checks only \(no Policy Pack defines a check or test for this repository\)/);
  assert.match(text, /  tsc SKIP — no tsconfig\.json or jsconfig\.json/);
  assert.match(text, /  Not gated: npm run lint/);
  assert.match(text, /  Advisory: UI files changed \(src\/app\.tsx, src\/styles\.css\); run svega test-ui to capture visual evidence/);
  assert.match(text, /  Next: svega rules generate/);

  const customText = formatGateReportText(report, evaluateReadiness({
    builtins: [{ tool: 'suppression' }],
    executables: [{ kind: 'check', id: 'lint', commands: ['npm run lint'], layer: 'project', packId: 'p', trusted: true }],
    packs: [{ id: 'p', layer: 'project', hasMatch: true, lockedRules: 0 }],
    detected: [],
    scripts: {},
  }));
  assert.match(customText, /  Check setup  Custom checks, tests or workflows configured \(2 configured checks\)/);

  const lockedText = formatGateReportText(report, evaluateReadiness({
    builtins: [{ tool: 'suppression' }],
    executables: [{ kind: 'check', id: 'lint', commands: ['npm run lint'], layer: 'org', packId: 'org', trusted: true }],
    packs: [{ id: 'org', layer: 'org', hasMatch: true, lockedRules: 1 }],
    detected: [],
    scripts: {},
  }));
  assert.match(lockedText, /  Check setup  Includes shared rules that cannot be overridden \(2 configured checks\)/);
});

test('repoIdentity and scaffoldPolicyPack enforce project pack repository scoping', () => {
  assert.deepEqual(repoIdentity({ root: '/tmp/my-repo', remoteUrl: 'git@github.com:acme/api.git' }), { org: 'acme', repoName: 'api' });
  assert.deepEqual(repoIdentity({ root: '/tmp/my-repo', packageName: '@acme/pkg' }), { repoName: '@acme/pkg' });
  assert.deepEqual(repoIdentity({ root: '/tmp/my-repo' }), { repoName: 'my-repo' });
  assert.equal(hasPackMatch(undefined), false);
  assert.equal(hasPackMatch({ repos: [] }), false);
  assert.equal(hasPackMatch({ repos: ['acme/api'] }), true);
  assert.throws(
    () => scaffoldPolicyPack({ id: 'p', name: 'p', scope: 'project' }),
    /A project pack must name its repository/,
  );
  const projectPack = scaffoldPolicyPack({ id: 'p', name: 'p', scope: 'project', match: { repos: ['acme/api'] } });
  assert.deepEqual(projectPack.match, { repos: ['acme/api'] });
});
