import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import type { ChangedScope, PatternCheckDefinition, PolicyPackManifest } from '../types.js';
import { matchesPatternFiles, runPatternAudit } from './pattern-audit.js';
import { formatPolicyExplainText, mergePolicyPacks, validatePolicyPack } from './policy-pack.js';
import { applyRatchet, buildBaselineSnapshot } from './ratchet.js';

function tempDir(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'svega-pattern-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('policy-pack validates filePatternChecks regex safety, merges verify.targets by kind, normalizes prerelease aliases, and rejects conflicts', () => {
  const orgPack: PolicyPackManifest = {
    version: 1,
    id: 'org-pack',
    name: 'Org',
    scope: 'org',
    filePatternChecks: [{
      id: 'no-eval',
      pattern: '\\beval\\s*\\(',
      isRegex: true,
      files: '*.js,*.ts',
      reason: 'Avoid eval',
      suggestedFix: 'Parse structured input instead.',
      enforce: 'locked',
    }],
    verify: {
      targets: [
        { kind: 'web', startCommand: 'npm run dev', checkInstructions: 'GET /' },
        { kind: 'cli', startCommand: 'node ./old', checkInstructions: 'node ./old --help' },
      ],
    },
  };

  const projectPack: PolicyPackManifest = {
    version: 1,
    id: 'proj-pack',
    name: 'Proj',
    scope: 'project',
    match: { repos: ['acme/app'] },
    filePatternChecks: [
      { id: 'no-eval', pattern: 'override', reason: 'Attempt to disable', disabled: true },
      { id: 'no-todo', pattern: 'TODO_FORBIDDEN', reason: 'No forbidden TODO' },
    ],
    verify: {
      targets: [{ kind: 'cli', startCommand: 'node ./bin/app', checkInstructions: 'node ./bin/app --help', skill: 'verify-cli' }],
    },
  };

  const merged = mergePolicyPacks([
    { manifest: orgPack, source: 'file:/org' },
    { manifest: projectPack, source: 'file:/proj' },
  ]);

  assert.equal(merged.patternChecks.length, 2);
  assert.equal(merged.patternChecks.find((r) => r.id === 'no-eval')?.pattern, '\\beval\\s*\\(');
  assert.ok(merged.lockedRuleIds.includes('no-eval'));
  assert.deepEqual(merged.verify?.targets, [
    { kind: 'web', startCommand: 'npm run dev', checkInstructions: 'GET /' },
    { kind: 'cli', startCommand: 'node ./bin/app', checkInstructions: 'node ./bin/app --help', skill: 'verify-cli' },
  ]);

  const explain = formatPolicyExplainText(merged);
  assert.match(explain, /Pattern checks:/);
  assert.match(explain, /no-eval/);
  assert.match(explain, /target cli startCommand=node \.\/bin\/app checkInstructions=node \.\/bin\/app --help skill=verify-cli/);

  const aliasNormalized = validatePolicyPack({
    version: 1,
    id: 'alias-pack',
    name: 'Alias',
    scope: 'team',
    guard: {
      patternChecks: [{ id: 'no-fixme', pattern: 'FIXME', reason: 'Fix before merge' }],
    },
    verify: {
      surfaces: [{ kind: 'api', launch: 'npm start', smoke: 'GET /health', skill: 'verify-api' }],
    },
  });
  assert.equal(aliasNormalized.guard, undefined);
  assert.deepEqual(aliasNormalized.filePatternChecks, [{ id: 'no-fixme', pattern: 'FIXME', reason: 'Fix before merge' }]);
  assert.deepEqual(aliasNormalized.verify?.targets, [{
    kind: 'api', startCommand: 'npm start', checkInstructions: 'GET /health', skill: 'verify-api',
  }]);
  assert.equal('surfaces' in (aliasNormalized.verify ?? {}), false);

  assert.throws(
    () => validatePolicyPack({
      version: 1, id: 'dup-pattern', name: 'Dup', scope: 'team',
      filePatternChecks: [{ id: 'a', pattern: 'A', reason: 'A' }],
      guard: { patternChecks: [{ id: 'b', pattern: 'B', reason: 'B' }] },
    }),
    /pack\.filePatternChecks.*pack\.guard\.patternChecks/,
  );

  assert.throws(
    () => validatePolicyPack({
      version: 1, id: 'dup-targets', name: 'Dup', scope: 'team',
      verify: {
        targets: [{ kind: 'cli', startCommand: 'node a' }],
        surfaces: [{ kind: 'cli', launch: 'node b' }],
      },
    }),
    /pack\.verify\.targets.*pack\.verify\.surfaces/,
  );

  assert.throws(
    () => validatePolicyPack({
      version: 1, id: 'dup-start', name: 'Dup', scope: 'team',
      verify: {
        targets: [{ kind: 'cli', startCommand: 'node a', launch: 'node b' }],
      },
    }),
    /pack\.verify\.targets\[0\]\.startCommand.*pack\.verify\.targets\[0\]\.launch/,
  );

  assert.throws(
    () => validatePolicyPack({
      version: 1, id: 'dup-check', name: 'Dup', scope: 'team',
      verify: {
        surfaces: [{ kind: 'cli', checkInstructions: 'node a --help', smoke: 'node b --help' }],
      },
    }),
    /pack\.verify\.surfaces\[0\]\.checkInstructions.*pack\.verify\.surfaces\[0\]\.smoke/,
  );

  assert.throws(
    () => validatePolicyPack({
      version: 1, id: 'bad', name: 'Bad', scope: 'team',
      filePatternChecks: [{ id: 'bad-re', pattern: '[unclosed', isRegex: true, reason: 'Broken' }],
    }),
    /Invalid pattern check regex/,
  );

  assert.throws(
    () => validatePolicyPack({
      version: 1, id: 'redos', name: 'ReDoS', scope: 'team',
      filePatternChecks: [{ id: 'nested', pattern: '(a+)+$', isRegex: true, reason: 'Nested' }],
    }),
    /Unsafe pattern check regex/,
  );

  assert.throws(
    () => validatePolicyPack({
      version: 1, id: 'long', name: 'Long', scope: 'team',
      filePatternChecks: [{ id: 'too-long', pattern: 'a'.repeat(600), reason: 'Too long' }],
    }),
    /exceeds maximum length/,
  );

  assert.throws(
    () => validatePolicyPack({
      version: 1, id: 'alt-redos', name: 'Alt', scope: 'team',
      filePatternChecks: [{ id: 'alt', pattern: '(a|aa)+$', isRegex: true, reason: 'Bad' }],
    }),
    /Unsafe pattern check regex/,
  );

  assert.throws(
    () => validatePolicyPack({
      version: 1, id: 'backref', name: 'Backref', scope: 'team',
      filePatternChecks: [{ id: 'br', pattern: '(foo)\\1', isRegex: true, reason: 'Bad' }],
    }),
    /Unsafe pattern check regex/,
  );

  const safeGrouped = validatePolicyPack({
    version: 1, id: 'safe', name: 'Safe', scope: 'team',
    filePatternChecks: [{ id: 'grouped', pattern: '(?:foo|bar)', isRegex: true, reason: 'Safe' }],
  });
  assert.equal(safeGrouped.filePatternChecks?.length, 1);
});

test('matchesPatternFiles handles bare filename globs, comma-separated globs, and path-scoped globs', () => {
  assert.equal(matchesPatternFiles(undefined, 'src/deep/file.ts'), true);
  assert.equal(matchesPatternFiles('*.js', 'app.js'), true);
  assert.equal(matchesPatternFiles('*.js', 'src/nested/app.js'), true);
  assert.equal(matchesPatternFiles('*.js', 'src/nested/app.ts'), false);
  assert.equal(matchesPatternFiles('*.ts, *.tsx', 'src/App.tsx'), true);
  assert.equal(matchesPatternFiles('src/*.ts', 'src/index.ts'), true);
  assert.equal(matchesPatternFiles('src/*.ts', 'other/src/index.ts'), false);
});

test('runPatternAudit enforces diff-lines, diff-files, baseline-fingerprint, skips binary/large/escaping files', async (t) => {
  const root = tempDir(t);
  const outside = tempDir(t);
  writeFileSync(join(outside, 'secret.js'), 'const x = new URLSearchParams();\n');

  mkdirSync(join(root, 'src'), { recursive: true });
  writeFileSync(join(root, 'src', 'app.js'), [
    'const legacy = new URLSearchParams("a=1");',
    'const ok = encodeURIComponent("a b");',
    'const fresh = new URLSearchParams("b=2");',
  ].join('\n'));
  writeFileSync(join(root, 'src', 'bin.js'), Buffer.from([0x55, 0x52, 0x00, 0x4c]));
  writeFileSync(join(root, 'src', 'huge.js'), 'URLSearchParams\n'.repeat(80_000));
  symlinkSync(join(outside, 'secret.js'), join(root, 'src', 'escape.js'));

  const rules: readonly PatternCheckDefinition[] = [
    {
      id: 'no-urlsearchparams',
      pattern: 'URLSearchParams',
      files: '*.js',
      reason: 'Encodes spaces as +',
      suggestedFix: 'Use encodeURIComponent.',
    },
    {
      id: 'no-legacy-marker',
      pattern: 'legacy',
      files: '*.js',
      reason: 'Legacy marker in touched file',
      ratchetMode: 'diff-files',
    },
    {
      id: 'baseline-rule',
      pattern: 'URLSearchParams',
      files: '*.js',
      reason: 'Baselined check',
      ratchetMode: 'baseline-fingerprint',
    },
  ];

  const scope: ChangedScope = {
    baseRef: 'HEAD',
    baseSha: '0'.repeat(40),
    changedFiles: ['src/app.js', 'src/bin.js', 'src/huge.js', 'src/escape.js'],
    changedLines: new Map([
      ['src/app.js', [{ start: 3, end: 3 }]],
      ['src/bin.js', [{ start: 1, end: 1 }]],
      ['src/huge.js', [{ start: 1, end: 1 }]],
      ['src/escape.js', [{ start: 1, end: 1 }]],
    ]),
  };

  const outputs = await runPatternAudit({ worktreeRoot: root, scope, rules });
  assert.equal(outputs.length, 3);

  const diffLines = outputs.find((o) => o.mode === 'diff-lines');
  assert.ok(diffLines !== undefined);
  assert.equal(diffLines.findings.length, 1);
  assert.equal(diffLines.findings[0]?.line, 3);
  assert.equal(diffLines.findings[0]?.ruleId, 'no-urlsearchparams');
  assert.equal(diffLines.findings[0]?.fixHint, 'Use encodeURIComponent.');
  assert.equal(applyRatchet(diffLines, scope).status, 'fail');

  const diffFiles = outputs.find((o) => o.mode === 'diff-files');
  assert.ok(diffFiles !== undefined);
  assert.equal(diffFiles.findings.length, 1);
  assert.equal(diffFiles.findings[0]?.line, 1);
  assert.equal(applyRatchet(diffFiles, scope).status, 'fail');

  const baseMode = outputs.find((o) => o.mode === 'baseline-fingerprint');
  assert.ok(baseMode !== undefined);
  assert.equal(baseMode.findings.length, 2);
  const snapshot = buildBaselineSnapshot(baseMode.findings);
  assert.equal(applyRatchet(baseMode, scope, snapshot).status, 'pass');
});
