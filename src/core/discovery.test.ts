import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { tryExecGitSyncInProcess } from './git.js';
import {
  applyWorkflowSuggestion,
  buildConventionSummary,
  defaultExtensionsConfigPath,
  discoverRepoConventions,
  discoverRepoSkills,
  formatExtensionsText,
  formatWorkflowSuggestionText,
  loadExtensionsConfig,
  resolveRepoExtensions,
  saveExtensionsConfig,
  suggestRepoExtensions,
  type ExtensionsConfig,
} from './extensions.js';
import { discoverSkillEcosystem, formatSkillEcosystemText } from './skill-ecosystem.js';
import { computeWorktreeId, detectPackageManager, detectStack, detectWorkspaceRoots } from './stack-detector.js';

function fixture(t: TestContext): string {
  const root = mkdtempSync(join(tmpdir(), 'svega-discovery-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function put(root: string, file: string, text = ''): void {
  const path = join(root, file);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

test('worktree IDs are the first 12 hexadecimal characters of the SHA-256 digest', () => {
  const root = join(tmpdir(), 'svega-example-worktree');
  assert.equal(computeWorktreeId(root), createHash('sha256').update(root).digest('hex').slice(0, 12));
});

test('package managers use lockfiles first, followed by the manifest and npm fallback', (t) => {
  const root = fixture(t);
  assert.equal(detectPackageManager(root), undefined);
  put(root, 'package.json', '{"packageManager":"volta@1"}');
  assert.equal(detectPackageManager(root), 'npm');
  for (const manager of ['npm', 'bun', 'yarn', 'pnpm']) {
    put(root, 'package.json', JSON.stringify({ packageManager: `${manager}@1.2.3` }));
    assert.equal(detectPackageManager(root), manager);
  }
  for (const [lockfile, manager] of Object.entries({
    'package-lock.json': 'npm',
    'bun.lock': 'bun',
    'bun.lockb': 'bun',
    'yarn.lock': 'yarn',
    'pnpm-lock.yaml': 'pnpm',
  })) {
    if (lockfile === 'bun.lockb') rmSync(join(root, 'bun.lock'));
    put(root, lockfile);
    assert.equal(detectPackageManager(root), manager);
  }
});

test('a pnpm packages declaration owns workspace detection, including an empty sequence', (t) => {
  const root = fixture(t);
  put(root, 'package.json', '{"workspaces":["legacy/*"]}');
  put(root, 'pnpm-workspace.yaml', 'packages: [] # intentionally empty\n');
  assert.deepEqual(detectWorkspaceRoots(root), []);

  put(root, 'pnpm-workspace.yaml', `packages:
  # both quoted and plain patterns are valid
  - 'packages/*'
  - '!packages/fixtures/**'
  - examples/* # a comment
catalog:
  ignored: 1.0.0
`);
  assert.deepEqual(detectWorkspaceRoots(root), ['packages/*', '!packages/fixtures/**', 'examples/*']);

  put(root, 'pnpm-workspace.yaml', 'packages: ["packages/{web,api}",\n  examples/*]\n');
  assert.deepEqual(detectWorkspaceRoots(root), ['packages/{web,api}', 'examples/*']);
});

test('workspace fallbacks use manifest declarations, Next.js directories, then src', (t) => {
  const root = fixture(t);
  assert.deepEqual(detectWorkspaceRoots(root), []);
  put(root, 'src/index.ts');
  assert.deepEqual(detectWorkspaceRoots(root), ['src']);
  put(root, 'app/page.tsx');
  put(root, 'pages/index.tsx');
  assert.deepEqual(detectWorkspaceRoots(root), ['app', 'pages']);

  put(root, 'pnpm-workspace.yaml', 'catalog:\n  packages: []\n');
  put(root, 'package.json', '{"workspaces":["packages/*"]}');
  assert.deepEqual(detectWorkspaceRoots(root), ['packages/*']);
  put(root, 'package.json', '{"workspaces":{"packages":["apps/*","libs/*"]}}');
  assert.deepEqual(detectWorkspaceRoots(root), ['apps/*', 'libs/*']);
});

test('an indented YAML document still treats top-level pnpm packages as authoritative', (t) => {
  const root = fixture(t);
  put(root, 'package.json', '{"workspaces":["legacy/*"]}');
  put(root, 'pnpm-workspace.yaml', '---\n  packages:\n    - apps/*\n  catalog:\n    example: 1.0.0\n');
  assert.deepEqual(detectWorkspaceRoots(root), ['apps/*']);
});

test('stack detection uses framework dependencies and technical files', (t) => {
  const root = fixture(t);
  const cases: ReadonlyArray<readonly [string, Readonly<Record<string, string>>]> = [
    ['generic', {}],
    ['generic', { 'package.json': '{"name":"nextjs","dependencies":{"vue":"1"}}' }],
    ['node-ts', { 'package.json': '{"devDependencies":{"typescript":"1"}}' }],
    ['node-ts', { 'tsconfig.json': '{}' }],
    ['infra', { 'infra/main.tf': '', 'tsconfig.json': '{}' }],
    ['mcp', { 'package.json': '{"optionalDependencies":{"@modelcontextprotocol/sdk":"1"}}' }],
    ['flutter', { 'pubspec.yaml': '', 'tsconfig.json': '{}' }],
    ['vue', { 'package.json': '{"dependencies":{"vue":"1"},"devDependencies":{"vite":"1"}}' }],
    ['vue', { 'package.json': '{"dependencies":{"vue":"1","vue-tsc":"1"}}' }],
    ['nestjs', { 'package.json': '{"dependencies":{"@nestjs/core":"1"}}' }],
    ['nextjs', { 'package.json': '{"dependencies":{"next":"1","@nestjs/core":"1"}}' }],
  ];
  for (const [index, [stack, files]] of cases.entries()) {
    const project = join(root, String(index));
    mkdirSync(project);
    for (const [file, text] of Object.entries(files)) put(project, file, text);
    assert.equal(detectStack(project), stack, JSON.stringify(files));
  }
});

test('the extensions config path follows XDG_CONFIG_HOME or the home config directory', (t) => {
  const home = fixture(t);
  const configDir = join(home, 'xdg-config');
  assert.equal(defaultExtensionsConfigPath(home, { XDG_CONFIG_HOME: configDir }), join(configDir, 'svega/extensions.json'));
  assert.equal(defaultExtensionsConfigPath(home, {}), join(home, '.config/svega/extensions.json'));
  assert.equal(defaultExtensionsConfigPath(home, { XDG_CONFIG_HOME: '' }), join(home, '.config/svega/extensions.json'));
});

test('saving extensions protects explicit and Git worktrees, including symlink destinations', (t) => {
  const root = fixture(t);
  const config: ExtensionsConfig = { version: 1, workflows: [], skills: [], conventions: [] };
  const target = join(root, 'target');
  mkdirSync(target);
  const forbiddenPath = join(target, 'missing/extensions.json');
  assert.throws(() => saveExtensionsConfig(config, forbiddenPath, { forbidInsideDir: target }), /worktree/i);
  assert.equal(existsSync(join(target, 'missing')), false);

  assert.notEqual(tryExecGitSyncInProcess(root, ['init', '--template=', '-q', '-b', 'main', target]), undefined);
  assert.throws(() => saveExtensionsConfig(config, forbiddenPath), /worktree/i);
  assert.equal(existsSync(join(target, 'missing')), false);

  const alias = join(root, 'alias');
  symlinkSync(target, alias, 'dir');
  assert.throws(() => saveExtensionsConfig(config, join(alias, 'nested/extensions.json')), /worktree/i);
  const linkedFile = join(root, 'symlink.json');
  symlinkSync(join(target, 'extensions.json'), linkedFile, 'file');
  assert.throws(() => saveExtensionsConfig(config, linkedFile), /worktree/i);
  assert.equal(existsSync(join(target, 'extensions.json')), false);

  put(root, 'linked-worktree/.git', 'gitdir: ../target/.git/worktrees/linked-worktree\n');
  assert.throws(() => saveExtensionsConfig(config, join(root, 'linked-worktree/extensions.json')), /worktree/i);

  const allowed = join(root, 'target-config/extensions.json');
  saveExtensionsConfig(config, allowed, { forbidInsideDir: target });
  assert.deepEqual(JSON.parse(readFileSync(allowed, 'utf8')), config);
});

test('loading extensions parses a versioned config and defaults missing entries', (t) => {
  const root = fixture(t);
  const path = join(root, 'extensions.json');
  assert.deepEqual(loadExtensionsConfig(path), { version: 1, workflows: [], skills: [], conventions: [] });

  const workflow = { id: 'lint', command: 'npm run lint', stage: 'pre-pr', required: false };
  put(root, 'extensions.json', JSON.stringify({ version: 1, workflows: [workflow] }));
  assert.deepEqual(loadExtensionsConfig(path), { version: 1, workflows: [workflow], skills: [], conventions: [] });

  put(root, 'extensions.json', '{"version":1,"workflows":[{"id":"lint","command":"npm run lint","stage":"unknown"}]}');
  assert.throws(() => loadExtensionsConfig(path), /workflows/);
  put(root, 'extensions.json', '{"version":2}');
  assert.throws(() => loadExtensionsConfig(path), /version/);
});

test('repository convention discovery finds instruction files, PR templates, and nested rules', (t) => {
  const root = fixture(t);
  const files = [
    'AGENTS.md', 'CLAUDE.md', 'GEMINI.md', 'CONTRIBUTING.md', '.github/copilot-instructions.md',
    '.github/pull_request_template.md', '.github/PULL_REQUEST_TEMPLATE/bug.md', 'docs/PULL_REQUEST_TEMPLATE.md',
    '.cursor/rules/style.mdc', '.claude/rules/backend/api.md', '.agents/rules/checks.md',
  ];
  for (const file of files) put(root, file);
  put(root, '.cursor/rules/placeholder.json');
  put(root, 'src/other.md');

  const conventions = discoverRepoConventions(root);
  assert.deepEqual(conventions.map(({ path }) => path).sort(), files.sort());
  assert.equal(conventions.find(({ path }) => path === '.github/pull_request_template.md')?.stage, 'pre-pr');
});

test('repository skill discovery requires a SKILL.md and identifies its harness', (t) => {
  const root = fixture(t);
  put(root, '.claude/skills/build/SKILL.md');
  put(root, '.agents/skills/review/SKILL.md');
  put(root, '.agents/skills/incomplete/README.md');
  put(root, '.cursor/skills/test/SKILL.md');
  symlinkSync(join(root, '.agents/skills/review'), join(root, '.claude/skills/review'), 'dir');

  const skills = discoverRepoSkills(root);
  assert.deepEqual(skills.map(({ source, name, path }) => [source, name, path]), [
    ['claude', 'build', '.claude/skills/build/SKILL.md'],
    ['claude', 'review', '.claude/skills/review/SKILL.md'],
    ['agents', 'review', '.agents/skills/review/SKILL.md'],
    ['cursor', 'test', '.cursor/skills/test/SKILL.md'],
  ]);
});

test('extension resolution adds local discoveries and prefers matching scoped entries', (t) => {
  const fixtureRoot = fixture(t);
  const root = join(fixtureRoot, 'payments-service');
  put(root, 'AGENTS.md');
  put(root, '.agents/skills/review/SKILL.md');
  const defaultLint = { id: 'lint', stage: 'pre-pr', command: 'npm run lint', required: false } satisfies ExtensionsConfig['workflows'][number];
  const scopedLint = { ...defaultLint, command: 'pnpm run lint', repoMatch: 'payments-*' };
  const config: ExtensionsConfig = {
    version: 1,
    workflows: [scopedLint, defaultLint, { ...defaultLint, id: 'other', repoMatch: 'another-repo' }],
    skills: [{ id: 'global', path: '/shared/skills/global/SKILL.md', stage: 'any' }],
    conventions: [{ id: 'AGENTS.md', path: 'AGENTS.md', stage: 'pre-build', repoMatch: root }],
  };

  const resolved = resolveRepoExtensions(root, config);
  assert.deepEqual(resolved.workflows, [scopedLint]);
  assert.deepEqual(resolved.skills.map(({ id }) => id), ['.agents/skills/review/SKILL.md', 'global']);
  assert.deepEqual(resolved.conventions, config.conventions);
});

test('workflow suggestions use detected manager commands for known scripts', (t) => {
  const root = fixture(t);
  assert.deepEqual(suggestRepoExtensions(root).workflows, []);

  put(root, 'package.json', '{"packageManager":"yarn@4.0.0","scripts":{"test":"node --test","lint":"eslint .","other":"unknown"}}');
  const yarn = suggestRepoExtensions(root);
  assert.equal(yarn.packageManager, 'yarn');
  assert.deepEqual(yarn.workflows.map(({ command, required }) => [command, required]), [
    ['yarn run lint', false], ['yarn run test', false],
  ]);
  put(root, 'pnpm-lock.yaml');
  const pnpm = suggestRepoExtensions(root);
  assert.equal(pnpm.packageManager, 'pnpm');
  assert.deepEqual(pnpm.workflows.map(({ command }) => command), ['pnpm run lint', 'pnpm run test']);
});

test('applying a workflow suggestion adds missing hooks without replacing configured hooks', (t) => {
  const root = fixture(t);
  put(root, 'package.json', '{"scripts":{"lint":"eslint .","test":"node --test"}}');
  const suggestion = suggestRepoExtensions(root);
  const config: ExtensionsConfig = {
    version: 1,
    workflows: [{ id: 'lint', command: 'npm run lint:strict', stage: 'pre-pr', required: true }],
    conventions: [],
    skills: [],
  };
  const applied = applyWorkflowSuggestion(config, suggestion);
  assert.deepEqual(applied.workflows.map(({ command }) => command), ['npm run lint:strict', 'npm run test']);
  assert.deepEqual(applyWorkflowSuggestion(applied, suggestion), applied);
  assert.deepEqual(resolveRepoExtensions(join(root, 'another-repo'), applied).workflows, config.workflows);
});

test('the convention summary reads local documents with their source paths', (t) => {
  const root = fixture(t);
  const repo = join(root, 'repo');
  put(root, 'repo/AGENTS.md', '# Repository instructions\n\nRun the unit tests.\n');
  put(root, 'repo/.cursor/rules/style.mdc', 'Use strict TypeScript.\n');
  put(root, 'outside.md', 'Outside the repository');
  symlinkSync(join(root, 'outside.md'), join(repo, 'outside.md'), 'file');

  const content = buildConventionSummary(repo, [
    { id: 'agents', path: 'AGENTS.md', stage: 'any' },
    { id: 'style', path: '.cursor/rules/style.mdc', stage: 'any' },
    { id: 'missing', path: 'MISSING.md', stage: 'any' },
    { id: 'linked', path: 'outside.md', stage: 'any' },
  ]);
  assert.equal(content, '## AGENTS.md\n\n# Repository instructions\n\nRun the unit tests.\n\n## .cursor/rules/style.mdc\n\nUse strict TypeScript.');
});

test('extension text shows workflow commands and discovered skill and convention paths', (t) => {
  const root = fixture(t);
  put(root, 'package.json', '{"scripts":{"lint":"eslint ."}}');
  put(root, 'AGENTS.md');
  put(root, '.agents/skills/review/SKILL.md');
  const config: ExtensionsConfig = { version: 1, workflows: [], skills: [], conventions: [] };
  const text = formatExtensionsText(resolveRepoExtensions(root, applyWorkflowSuggestion(config, suggestRepoExtensions(root))));
  assert.match(text, /\[pre-pr\] lint.*npm run lint/);
  assert.match(text, /\.agents\/skills\/review\/SKILL\.md/);
  assert.match(text, /AGENTS\.md/);
});

test('workflow suggestion text identifies the package manager and suggested commands', (t) => {
  const root = fixture(t);
  assert.match(formatWorkflowSuggestionText(suggestRepoExtensions(root)), /No workflow hooks suggested/);
  put(root, 'package.json', '{"packageManager":"bun@1.0.0","scripts":{"test":"node --test"}}');
  const text = formatWorkflowSuggestionText(suggestRepoExtensions(root));
  assert.match(text, /Suggested workflow hooks \(bun\)/);
  assert.match(text, /\[post-build\] test.*bun run test/);
});

test('the skill ecosystem checks both plugin and loose skills and reports the pstack adapter', (t) => {
  const homeDir = fixture(t);
  const svegaRoot = join(homeDir, 'package');
  const options = { homeDir, svegaRoot, env: {} };
  const empty = discoverSkillEcosystem(options);
  assert.equal(empty.hasPstack, false);
  assert.equal(empty.pstackSkillPath, undefined);
  assert.equal(empty.pstackAdapterPath, undefined);
  assert.deepEqual(empty.bundled.map(({ name }) => name), ['svega', 'svega-help', 'svega-pack', 'svega-verify', 'svega-autopilot', 'svega-evolve']);
  assert.equal(empty.pstack.length, 8);
  assert.equal(empty.companions.length, 4);
  assert.ok([...empty.bundled, ...empty.pstack, ...empty.companions].every(({ installed }) => !installed));

  const gemini = '.gemini/config/plugins/pstack';
  const poteto = `${gemini}/skills/poteto-mode/SKILL.md`;
  const adapter = `${gemini}/docs/harness/claude-code.md`;
  const paths = new Map([
    ['svega', 'package/skills/svega/SKILL.md'], ['poteto-mode', poteto],
    ['architect', '.cursor/plugins/pstack/skills/architect/SKILL.md'],
    ['blast-radius', '.agents/skills/blast-radius/SKILL.md'], ['tdd', '.claude/skills/tdd/SKILL.md'],
    ['orca-cli', '.agents/skills/orca-cli/SKILL.md'], ['orchestration', '.claude/skills/orchestration/SKILL.md'],
    ['figma-design-to-code', '.cursor/skills/figma-design-to-code/SKILL.md'],
    ['notion-spec-to-implementation', '.gemini/skills/notion-spec-to-implementation/SKILL.md'],
  ]);
  for (const path of paths.values()) put(homeDir, path);
  put(homeDir, adapter);
  put(homeDir, '.claude/skills/arena/README.md');
  put(homeDir, '.agents/skills/poteto-mode/SKILL.md');

  const report = discoverSkillEcosystem(options);
  assert.equal(report.hasPstack, true);
  assert.equal(report.pstackSkillPath, join(homeDir, poteto));
  assert.equal(report.pstackAdapterPath, join(homeDir, adapter));
  for (const skill of [...report.bundled, ...report.pstack, ...report.companions]) {
    const expected = paths.get(skill.name);
    assert.equal(skill.installed, expected !== undefined, skill.name);
    assert.equal(skill.path, expected === undefined ? undefined : join(homeDir, expected), skill.name);
  }
});

test('skill ecosystem text lists installed paths and reports missing skills', (t) => {
  const home = fixture(t);
  put(home, '.agents/skills/poteto-mode/SKILL.md');
  const report = discoverSkillEcosystem({ env: { HOME: home }, svegaRoot: join(home, 'package') });
  const text = formatSkillEcosystemText(report);
  assert.match(text, /Bundled skills[\s\S]*svega-help.*missing/);
  assert.match(text, /pstack skills[\s\S]*poteto-mode.*\.agents\/skills\/poteto-mode\/SKILL\.md/);
  assert.match(text, /Companion skills[\s\S]*orca-cli.*missing/);
});
