import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { dirname, join, relative, resolve, sep } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { runCliInProcess } from './cli-test-runner.test.fixture.js';
import { repeatedReviewAdvice } from './core/agent-fix-feedback.js';
import type { WorkEvent } from './types.js';

const project = fileURLToPath(new URL('..', import.meta.url));
const skillsRoot = join(project, 'skills');
const routerRoot = join(skillsRoot, 'svega');
const playbooksRoot = join(routerRoot, 'playbooks');

const ALL_SKILLS = [
  'svega',
  'svega-autopilot',
  'svega-evolve',
  'svega-help',
  'svega-pack',
  'svega-verify',
] as const;

const MODEL_VISIBLE_SKILLS = new Set<string>(['svega', 'svega-autopilot', 'svega-verify']);
const USER_ONLY_SKILLS = new Set<string>(['svega-pack', 'svega-evolve', 'svega-help']);
const ALIAS_SKILLS = ['svega-autopilot', 'svega-verify', 'svega-pack', 'svega-evolve', 'svega-help'] as const;

const EXPECTED_PLAYBOOKS = [
  'bug-fix.md',
  'change.md',
  'merge-pr.md',
  'parallel-tasks.md',
  'prevent-recurring-issues.md',
  'review-change.md',
  'setup.md',
] as const;

const RETIRED_JARGON_PATTERN = new RegExp(
  [
    ['ket', 'chup'].join(''),
    '\\bw1\\b',
    '\\bPlumbing\\b',
    'Inverted Pyramid',
    'stop-the-line',
    '\\bframed\\b',
    'repro-verified',
    '\\bbootstrapped\\b',
    '\\bgoverned\\b',
    '\\bget green\\b',
    '\\bitem 0\\b',
    '\\boff trunk\\b',
    '\\bfan-out\\b',
  ].join('|'),
  'i',
);

const HEDGE_PATTERN =
  /\b(?:should|could|might|consider|try to|if possible|when practical|as needed|when present|where appropriate|as appropriate|authorized)\b/i;

const RELATIVE_PATH_PATTERN =
  /(?<![A-Za-z0-9_.-])(\.\.\/[A-Za-z0-9._/-]+|(?:playbooks|references)\/[A-Za-z0-9._/-]+|(?:worker|discipline)\.md)(?![A-Za-z0-9_.-])/g;

const COMMAND_MENTION_PATTERN = /(?<![/A-Za-z0-9_.-])svega[ \t]+([a-z][a-z0-9-]*)/g;

function countLines(text: string): number {
  if (text.length === 0) {
    return 0;
  }
  const normalized = text.endsWith('\n') ? text.slice(0, -1) : text;
  return normalized.split('\n').length;
}

function parseFrontmatter(text: string): ReadonlyMap<string, string> {
  const match = /^---\n([\s\S]*?)\n---(?:\n|$)/.exec(text);
  assert.ok(match !== null, 'SKILL.md must start with YAML frontmatter');
  const body = match[1];
  assert.ok(body !== undefined);
  const fields = new Map<string, string>();
  for (const line of body.split('\n')) {
    const colon = line.indexOf(':');
    if (colon > 0) {
      fields.set(line.slice(0, colon).trim(), line.slice(colon + 1).trim());
    }
  }
  return fields;
}

let cachedTrackedFiles: ReadonlySet<string> | undefined;

function resolveGitIndexPath(root: string): string {
  const dotGit = join(root, '.git');
  if (statSync(dotGit, { throwIfNoEntry: false })?.isFile()) {
    const match = /^gitdir:\s*(.+)$/m.exec(readFileSync(dotGit, 'utf8'));
    if (match?.[1] !== undefined) return resolve(root, match[1].trim(), 'index');
  }
  return join(dotGit, 'index');
}

function parseGitIndexPaths(indexBuf: Buffer): ReadonlySet<string> | undefined {
  if (indexBuf.length < 32 || indexBuf.subarray(0, 4).toString('latin1') !== 'DIRC') return undefined;
  const version = indexBuf.readUInt32BE(4);
  if (version !== 2 && version !== 3) return undefined;
  const count = indexBuf.readUInt32BE(8);
  const limit = indexBuf.length - 20;
  const paths = new Set<string>();
  let offset = 12;
  for (let i = 0; i < count; i++) {
    if (offset + 62 >= limit) return undefined;
    const flags = indexBuf.readUInt16BE(offset + 60);
    const headerLen = (flags & 0x4000) !== 0 ? 64 : 62;
    const nul = indexBuf.indexOf(0, offset + headerLen);
    if (nul < 0 || nul >= limit) return undefined;
    paths.add(indexBuf.subarray(offset + headerLen, nul).toString('utf8'));
    offset += ((nul - offset) + 8) & ~7;
  }
  return paths;
}

function trackedFiles(): ReadonlySet<string> {
  if (cachedTrackedFiles !== undefined) return cachedTrackedFiles;
  const indexPath = resolveGitIndexPath(project);
  if (statSync(indexPath, { throwIfNoEntry: false })?.isFile()) {
    const parsed = parseGitIndexPaths(readFileSync(indexPath));
    if (parsed !== undefined) {
      cachedTrackedFiles = parsed;
      return parsed;
    }
  }
  const output = execFileSync('git', ['ls-files', '-z'], { cwd: project, encoding: 'utf8' });
  cachedTrackedFiles = new Set(output.split('\0').filter(Boolean));
  return cachedTrackedFiles;
}

async function collectSkillFiles(excludePackTemplates: boolean): Promise<string[]> {
  const entries = await readdir(skillsRoot, { recursive: true, withFileTypes: true });
  return entries
    .filter((entry) => {
      if (!entry.isFile() || !entry.name.endsWith('.md')) {
        return false;
      }
      if (excludePackTemplates && entry.name === 'pack-templates.md') {
        return false;
      }
      return true;
    })
    .map((entry) => join(entry.parentPath, entry.name))
    .sort();
}

test('skills contract: six skill directories exist with expected model visibility', async () => {
  const entries = await readdir(skillsRoot, { withFileTypes: true });
  const dirs = entries
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
  assert.deepEqual(dirs, [...ALL_SKILLS]);

  for (const name of ALL_SKILLS) {
    const text = await readFile(join(skillsRoot, name, 'SKILL.md'), 'utf8');
    const frontmatter = parseFrontmatter(text);
    assert.equal(frontmatter.get('name'), name);
    const disabled = frontmatter.get('disable-model-invocation') === 'true';
    if (USER_ONLY_SKILLS.has(name)) {
      assert.equal(disabled, true, `${name} must set disable-model-invocation: true`);
    } else if (MODEL_VISIBLE_SKILLS.has(name)) {
      assert.equal(disabled, false, `${name} must remain model-visible`);
    }
  }
});

test('skills contract: each alias SKILL.md is at most 8 lines and points to ../svega/SKILL.md', async () => {
  for (const name of ALIAS_SKILLS) {
    const text = await readFile(join(skillsRoot, name, 'SKILL.md'), 'utf8');
    const lines = countLines(text);
    assert.ok(lines <= 8, `${name}/SKILL.md is ${lines} lines (max 8)`);
    assert.ok(text.includes('../svega/SKILL.md'), `${name}/SKILL.md must point to ../svega/SKILL.md`);
  }
});

test('skills contract: skills/svega/playbooks holds the exact seven playbooks', async () => {
  const entries = await readdir(playbooksRoot, { withFileTypes: true });
  const files = entries
    .filter((entry) => entry.isFile())
    .map((entry) => entry.name)
    .sort();
  assert.deepEqual(files, [...EXPECTED_PLAYBOOKS]);
});

test('skills contract: each playbook meets line budget, ownership line, and Reply footer', async () => {
  for (const name of EXPECTED_PLAYBOOKS) {
    const text = await readFile(join(playbooksRoot, name), 'utf8');
    const lines = countLines(text);
    assert.ok(lines <= 20, `playbooks/${name} is ${lines} lines (max 20)`);
    const nonBlank = text
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
    const heading = nonBlank[0];
    const ownership = nonBlank[1];
    const reply = nonBlank.at(-1);
    assert.ok(heading !== undefined && heading.startsWith('#'), `playbooks/${name} must start with a heading`);
    assert.ok(
      ownership !== undefined && ownership.startsWith('**') && ownership.endsWith('**') && ownership.length > 4,
      `playbooks/${name} first line after heading must be bold ownership statement`,
    );
    assert.ok(reply !== undefined && reply.startsWith('**Reply:**'), `playbooks/${name} must end with **Reply:**`);
  }
});

test('skills contract: router, worker, discipline, playbooks, and cli reference stay within line budgets', async () => {
  const routerLines = countLines(await readFile(join(routerRoot, 'SKILL.md'), 'utf8'));
  const workerLines = countLines(await readFile(join(routerRoot, 'worker.md'), 'utf8'));
  const disciplineLines = countLines(await readFile(join(routerRoot, 'discipline.md'), 'utf8'));
  const cliRefLines = countLines(await readFile(join(routerRoot, 'references', 'cli.md'), 'utf8'));

  assert.ok(routerLines <= 90, `SKILL.md is ${routerLines} lines (max 90)`);
  assert.ok(workerLines <= 12, `worker.md is ${workerLines} lines (max 12)`);
  assert.ok(disciplineLines <= 14, `discipline.md is ${disciplineLines} lines (max 14)`);
  assert.ok(cliRefLines <= 90, `references/cli.md is ${cliRefLines} lines (max 90)`);

  let playbooksTotal = 0;
  for (const name of EXPECTED_PLAYBOOKS) {
    playbooksTotal += countLines(await readFile(join(playbooksRoot, name), 'utf8'));
  }
  const combined = routerLines + workerLines + disciplineLines + playbooksTotal;
  assert.ok(combined <= 300, `router + worker + discipline + playbooks is ${combined} lines (max 300)`);
});

test('skills contract: no hedge words in router, worker, discipline, or playbooks', async () => {
  const files = [
    join(routerRoot, 'SKILL.md'),
    join(routerRoot, 'worker.md'),
    join(routerRoot, 'discipline.md'),
    ...EXPECTED_PLAYBOOKS.map((name) => join(playbooksRoot, name)),
  ];
  for (const file of files) {
    const text = await readFile(file, 'utf8');
    const match = HEDGE_PATTERN.exec(text);
    assert.equal(match, null, `Found forbidden hedge word "${match?.[0] ?? ''}" in ${relative(project, file)}`);
  }
});

test('skills contract: router contains literal worker kickoff instruction and names every playbook', async () => {
  const router = await readFile(join(routerRoot, 'SKILL.md'), 'utf8');
  assert.ok(
    router.includes('Read <this folder>/worker.md before anything else.'),
    'SKILL.md must include literal worker kickoff instruction',
  );
  for (const name of EXPECTED_PLAYBOOKS) {
    assert.ok(router.includes(`playbooks/${name}`), `SKILL.md must name playbooks/${name}`);
  }
});

test('skills contract: relative paths in skill files resolve to tracked files and never contain ../../', async () => {
  const tracked = trackedFiles();
  const files = await collectSkillFiles(false);
  for (const file of files) {
    const relFile = relative(project, file);
    const text = await readFile(file, 'utf8');
    assert.equal(text.includes('../../'), false, `${relFile} must not contain ../../`);

    const parts = relative(skillsRoot, file).split(sep);
    const skillName = parts[0];
    assert.ok(skillName !== undefined);
    const skillDir = join(skillsRoot, skillName);

    for (const match of text.matchAll(RELATIVE_PATH_PATTERN)) {
      const refPath = match[1];
      if (refPath === undefined || refPath.endsWith('/')) {
        continue;
      }
      const baseDir = refPath.startsWith('../') ? dirname(file) : skillDir;
      const target = relative(project, resolve(baseDir, refPath)).split(sep).join('/');
      assert.ok(tracked.has(target), `${relFile} references "${refPath}" -> "${target}" which is not a tracked file`);
    }
  }
});

test('skills contract: every svega <command> mention under skills/ is a valid CLI command', async () => {
  const files = await collectSkillFiles(true);
  const commands = new Set<string>();
  for (const file of files) {
    const text = await readFile(file, 'utf8');
    for (const match of text.matchAll(COMMAND_MENTION_PATTERN)) {
      const command = match[1];
      if (command !== undefined) {
        commands.add(command);
      }
    }
  }
  assert.ok(commands.size > 0, 'Expected at least one svega <command> mention');

  for (const command of [...commands].sort()) {
    const help = await runCliInProcess([command, '--help'], { cwd: project, timeoutMs: 30_000 });
    assert.equal(help.code, 0, `${command} --help failed: ${help.stderr}`);
  }
});

test('skills contract: references/cli.md primary table matches svega help --all --json primary commands', async () => {
  const { code, stdout, stderr } = await runCliInProcess(['help', '--all', '--json'], {
    cwd: project,
    timeoutMs: 30_000,
  });
  assert.equal(code, 0, stderr);
  const parsed: unknown = JSON.parse(stdout);
  assert.ok(typeof parsed === 'object' && parsed !== null && 'primary' in parsed && Array.isArray(parsed.primary));
  const expectedPrimary = parsed.primary.filter((entry): entry is string => typeof entry === 'string');

  const cliRef = await readFile(join(routerRoot, 'references', 'cli.md'), 'utf8');
  const sectionMatch = /## Primary commands\n([\s\S]*?)(?:\n## |\n?$)/.exec(cliRef);
  assert.ok(sectionMatch !== null && sectionMatch[1] !== undefined, 'references/cli.md must have a Primary commands section');

  const documentedPrimary: string[] = [];
  for (const line of sectionMatch[1].split('\n')) {
    const rowMatch = /^\|\s*`([a-z][a-z0-9-]*)`\s*\|/.exec(line.trim());
    if (rowMatch?.[1] !== undefined) {
      documentedPrimary.push(rowMatch[1]);
    }
  }
  assert.deepEqual(documentedPrimary, expectedPrimary);
});

test('skills contract: zero retired puns or jargon appear anywhere under skills/', async () => {
  const files = await collectSkillFiles(false);
  for (const file of files) {
    const text = await readFile(file, 'utf8');
    const match = RETIRED_JARGON_PATTERN.exec(text);
    assert.equal(match, null, `Found retired term "${match?.[0] ?? ''}" in ${relative(project, file)}`);
  }
});

test('skills contract: model-checks reference is tracked, hedge-free, and wired into planning and review', async () => {
  const tracked = trackedFiles();
  const modelChecksRel = 'skills/svega/references/model-checks.md';
  assert.ok(tracked.has(modelChecksRel), `${modelChecksRel} must exist and be tracked in git`);

  const modelChecksText = await readFile(join(project, modelChecksRel), 'utf8');
  const hedgeMatch = HEDGE_PATTERN.exec(modelChecksText);
  assert.equal(
    hedgeMatch,
    null,
    `Found forbidden hedge word "${hedgeMatch?.[0] ?? ''}" in ${modelChecksRel}`,
  );

  const referencingFiles = [
    join(routerRoot, 'SKILL.md'),
    join(playbooksRoot, 'setup.md'),
    join(playbooksRoot, 'bug-fix.md'),
    join(playbooksRoot, 'change.md'),
    join(playbooksRoot, 'review-change.md'),
    join(playbooksRoot, 'parallel-tasks.md'),
    join(routerRoot, 'references', 'cli.md'),
  ];
  for (const file of referencingFiles) {
    const text = await readFile(file, 'utf8');
    assert.ok(
      text.includes('references/model-checks.md'),
      `${relative(project, file)} must reference references/model-checks.md`,
    );
  }

  const reviewPlaybook = await readFile(join(playbooksRoot, 'review-change.md'), 'utf8');
  assert.ok(
    reviewPlaybook.includes('svega check-model --spec <id> --verify-mutants'),
    'playbooks/review-change.md must require svega check-model --spec <id> --verify-mutants',
  );
});

test('skills contract: documented failed-review summaries produce advice only for one matching cause', () => {
  for (const path of ['worker.md', 'playbooks/change.md', 'playbooks/bug-fix.md']) {
    assert.ok(readFileSync(join(routerRoot, path), 'utf8').includes('references/repeated-review.md'), path);
  }
  const reference = readFileSync(join(routerRoot, 'references', 'repeated-review.md'), 'utf8');
  const [first, second] = [...reference.matchAll(/^```text\n([\s\S]*?)\n```$/gm)].map((match) => match[1]);
  assert.ok(first !== undefined && second !== undefined);
  const advise = (firstNote: string, secondNote: string) => repeatedReviewAdvice(
    [firstNote, secondNote].flatMap((note, attempt): WorkEvent[] => [
      { at: `2026-01-0${attempt + 1}T00:00:00.000Z`, from: 'in-progress', to: 'checks-passed', cause: 'gate' },
      { at: `2026-01-0${attempt + 1}T01:00:00.000Z`, from: 'checks-passed', to: 'in-progress', cause: 'verdict', note },
    ]),
  );

  const advice = advise(first, second);
  assert.equal(advice?.invariant, 'request.single-effect');
  assert.equal(advice?.counterexample, 'Drop the first response at the client, retry with the same request key, and two orders are created.');
  assert.deepEqual(advice, {
    invariant: 'request.single-effect',
    counterexample: 'Drop the first response at the client, retry with the same request key, and two orders are created.',
    proposal: 'Make request.single-effect impossible through an API or type boundary, and keep a failing counterexample as a regression test.',
  });

  assert.equal(advise(first, second.replace(/^Invariant: .*$/m, 'Invariant: response.ordered')), undefined);
  assert.equal(advise(first, second.replace(/^Feature: .*$/m, 'Feature: feature.order-cancel')), undefined);
  assert.equal(advise(first, second.replace(/^Feature: .*\n/m, '')), undefined);
  assert.equal(advise(first, 'The test database did not start, so no product cause is verified.'), undefined);
});

test('skills contract: cleanup rule ships with the skill and is mandatory at every entry point', () => {
  const rulePath = 'skills/svega/references/cleanup.md';
  assert.ok(trackedFiles().has(rulePath));
  const manifest: unknown = JSON.parse(readFileSync(join(project, 'package.json'), 'utf8'));
  assert.ok(typeof manifest === 'object' && manifest !== null && 'files' in manifest);
  assert.ok(Array.isArray(manifest.files) && manifest.files.includes('skills/'));
  const entries = [
    ['AGENTS.md', `](${rulePath})`],
    ['skills/svega/SKILL.md', '`references/cleanup.md`'],
    ['skills/svega/worker.md', '`references/cleanup.md`'],
  ] as const;
  const condition = [/\bmust\b/i, /\bverify\b/i, /\bcomplet/i, /\bfailure\b/i, /\bcancellation\b/i, /\binterrupted handoff\b/i];
  for (const [path, link] of entries) {
    const line = readFileSync(join(project, path), 'utf8').split('\n').find(candidate => candidate.includes(link));
    assert.ok(line !== undefined, `${path} must link the cleanup rule`);
    for (const required of condition) assert.match(line, required, path);
  }
});

test('skills contract: cleanup rule states ownership, removal, and verification constraints', () => {
  const rule = readFileSync(join(routerRoot, 'references', 'cleanup.md'), 'utf8');
  const constraints = [
    /coordinator.*implementer.*independent reviewer/i,
    /exact name, ID, or path/,
    /resuming/,
    /unowned/,
    /stopped databases/,
    /shared caches/,
    /review evidence/,
    /delete by glob/,
    /permission to delete data/,
    /`docker run --rm`/,
    /`docker rm -fv <container>`/,
    /`docker compose -p <project> down -v`/,
    /`docker volume rm <volume>`/,
    /`docker container inspect`/,
    /`docker volume inspect`/,
    /anonymous volume/,
    /node_modules/,
    /\.tmp\//,
    /`out\/`/,
    /Never run `docker system prune`, `docker container prune`/,
    /mktemp -d/,
    /trap .* EXIT/,
    /trap .* INT/,
    /trap .* TERM/,
    /`await browser\.close\(\)` in a `finally` block/,
    /Never use `kill -9`/,
    /stays incomplete/,
    /coordinator must .*verify cleanup before closing/i,
    /`none`/,
  ];
  for (const required of constraints) assert.match(rule, required);
  assert.match(rule.replace(/^~~~[\s\S]*?^~~~$/gm, ''), /NODE_COMPILE_CACHE/);
  const examples = [
    [rule, 'scratch'],
    [readFileSync(join(project, 'docs', 'architecture', 'analysis.md'), 'utf8'), 'AUDIT_ROOT'],
  ] as const;
  for (const [text, variable] of examples) {
    const allocation = text.search(new RegExp(`${variable}="?\\$\\(mktemp -d`));
    assert.ok(allocation >= 0, variable);
    const setup = text.slice(0, allocation);
    assert.match(setup, new RegExp(`^ *${variable}=$`, 'm'));
    assert.match(setup, new RegExp(`-n "\\$${variable}"`));
    for (const signal of ['EXIT', 'INT', 'TERM']) assert.match(setup, new RegExp(`^ *trap .* ${signal}$`, 'm'));
    assert.match(setup, new RegExp(`\\[ ! -e "\\$${variable}" \\]`));
    assert.match(text, new RegExp(`^ *${variable}="?\\$\\(mktemp -d .*\\)"? \\|\\| \\{ ${variable}=; exit 1; \\}$`, 'm'));
  }
});
