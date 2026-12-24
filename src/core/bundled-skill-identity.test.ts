import assert from 'node:assert/strict';
import { createServer } from 'node:net';
import { createHash } from 'node:crypto';
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { BUNDLED_SKILLS } from './skill-ecosystem.js';
import { measureBundledSkills } from './bundled-skill-identity.js';

function fixture(t: TestContext): string {
  const root = mkdtempSync(join(tmpdir(), 'svega-bundled-skill-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function put(root: string, relativePath: string, contents: string): void {
  const path = join(root, 'skills', relativePath);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, contents);
}

function populate(root: string, reverse = false): void {
  for (const name of [...BUNDLED_SKILLS].sort((left, right) => left.localeCompare(right) * (reverse ? -1 : 1))) {
    put(root, `${name}/SKILL.md`, `# ${name}\n`);
    put(root, `${name}/references/nested.txt`, `${name} reference\n`);
  }
}

function expectedDigest(files: readonly (readonly [string, string])[]): string {
  const pairs = files.map(([path, contents]) => [
    path,
    createHash('sha256').update(contents).digest('hex'),
  ]).sort(([left], [right]) => (left ?? '') < (right ?? '') ? -1 : (left ?? '') > (right ?? '') ? 1 : 0);
  return createHash('sha256').update(JSON.stringify(pairs), 'utf8').digest('hex');
}

test('bundled skill identity is stable across creation order and package location', async (t) => {
  const first = fixture(t);
  const second = fixture(t);
  populate(first);
  populate(second, true);
  assert.deepEqual(await measureBundledSkills(first), await measureBundledSkills(second));

  const files = BUNDLED_SKILLS.flatMap((name) => [
    [`${name}/SKILL.md`, `# ${name}\n`] as const,
    [`${name}/references/nested.txt`, `${name} reference\n`] as const,
  ]);
  assert.deepEqual(await measureBundledSkills(first), {
    sha256: expectedDigest(files),
    files: BUNDLED_SKILLS.length * 2,
  });
});

test('package root symlinks resolve and unlisted siblings do not affect identity', async (t) => {
  const root = fixture(t);
  const link = join(root, 'package-link');
  const packageRoot = join(root, 'package');
  mkdirSync(packageRoot);
  populate(packageRoot);
  symlinkSync(packageRoot, link, 'dir');
  const before = await measureBundledSkills(packageRoot);
  put(packageRoot, 'unlisted/SKILL.md', 'ignored');
  assert.deepEqual(await measureBundledSkills(link), before);
});

test('identity changes for byte, relative path, and nested content changes', async (t) => {
  const root = fixture(t);
  populate(root);
  const original = await measureBundledSkills(root);
  assert.ok(original);

  put(root, 'svega/SKILL.md', '# changed\n');
  assert.notEqual((await measureBundledSkills(root))?.sha256, original.sha256);
  put(root, 'svega/SKILL.md', '# svega\n');
  put(root, 'svega/references/nested.txt', 'changed reference\n');
  assert.notEqual((await measureBundledSkills(root))?.sha256, original.sha256);
  put(root, 'svega/references/nested.txt', 'svega reference\n');
  rmSync(join(root, 'skills', 'svega', 'references', 'nested.txt'));
  put(root, 'svega/references/renamed.txt', 'svega reference\n');
  const renamed = await measureBundledSkills(root);
  assert.notEqual(renamed?.sha256, original.sha256);
  assert.equal(renamed?.files, original.files);
});

test('missing, empty, linked, or non-regular bundle entries return null', async (t) => {
  const root = fixture(t);
  populate(root);
  assert.ok(await measureBundledSkills(root));

  rmSync(join(root, 'skills', BUNDLED_SKILLS[0], 'SKILL.md'));
  assert.equal(await measureBundledSkills(root), null);
  put(root, `${BUNDLED_SKILLS[0]}/SKILL.md`, '');
  assert.equal(await measureBundledSkills(root), null);
  put(root, `${BUNDLED_SKILLS[0]}/SKILL.md`, 'restored');

  const linked = join(root, 'skills', BUNDLED_SKILLS[0], 'linked.txt');
  symlinkSync(join(root, 'skills', BUNDLED_SKILLS[0], 'SKILL.md'), linked);
  assert.equal(await measureBundledSkills(root), null);
  rmSync(linked);
  mkdirSync(join(root, 'skills', BUNDLED_SKILLS[0], 'empty-dir'));
  assert.ok(await measureBundledSkills(root));
  symlinkSync(join(root, 'skills', BUNDLED_SKILLS[0], 'references'), join(root, 'skills', BUNDLED_SKILLS[0], 'linked-dir'), 'dir');
  assert.equal(await measureBundledSkills(root), null);
  rmSync(join(root, 'skills', BUNDLED_SKILLS[0], 'linked-dir'));

  if (process.platform === 'win32') return;
  const socketDir = mkdtempSync(join(root, 'skills', BUNDLED_SKILLS[0], 'p'.repeat(110)));
  const socketPath = join(socketDir, 'socket');
  const server = createServer();
  const cwd = process.cwd();
  try {
    process.chdir(socketDir);
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen('socket', resolve);
    });
    assert.ok(lstatSync(socketPath).isSocket());
    assert.equal(await measureBundledSkills(root), null);
  } finally {
    try {
      if (server.listening) {
        await new Promise<void>((resolve, reject) => {
          server.close((error) => error === undefined ? resolve() : reject(error));
        });
      }
    } finally {
      process.chdir(cwd);
    }
  }
});

test('missing skill directories and skills root return null', async (t) => {
  const root = fixture(t);
  assert.equal(await measureBundledSkills(root), null);
  populate(root);
  rmSync(join(root, 'skills', BUNDLED_SKILLS[0]), { recursive: true });
  assert.equal(await measureBundledSkills(root), null);
});

test('unreadable skills root returns null when listing is denied', async (t) => {
  const root = fixture(t);
  populate(root);
  const skillsRoot = join(root, 'skills');
  chmodSync(skillsRoot, 0o111);
  try {
    let listingDenied = false;
    try {
      await readdir(skillsRoot);
    } catch {
      listingDenied = true;
    }
    const result = await measureBundledSkills(root);
    if (listingDenied) assert.equal(result, null);
    else assert.ok(result);
  } finally {
    chmodSync(skillsRoot, 0o755);
  }
});
