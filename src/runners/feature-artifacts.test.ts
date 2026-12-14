import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { requiredArtifacts } from './feature-artifacts.js';

const posixOnly = { skip: process.platform === 'win32' };
const emptySha = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';

function fixture(t: TestContext): { readonly evidence: string; readonly outside: string } {
  const base = mkdtempSync(join(tmpdir(), 'svega-feature-artifacts-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const evidence = join(base, 'evidence');
  const outside = join(base, 'outside');
  mkdirSync(evidence);
  mkdirSync(outside);
  return { evidence, outside };
}

function write(root: string, path: string, content: string | Uint8Array = ''): void {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), content);
}

async function collect(dir: string, globs: readonly string[]): Promise<{ readonly paths: readonly string[]; readonly absent: readonly string[] }> {
  const { artifacts, absent } = await requiredArtifacts(dir, globs);
  return { paths: artifacts.map((artifact) => artifact.path), absent };
}

test('hits follow the glob order, sort within a glob, and appear once', async (t) => {
  const { evidence } = fixture(t);
  for (const path of ['z.log', 'b.png', 'a.png', 'notes.txt']) write(evidence, path);

  assert.deepEqual(await collect(evidence, ['z.log', '*.png', 'a.png', '*']), {
    paths: ['z.log', 'a.png', 'b.png', 'notes.txt'],
    absent: [],
  });
});

test('missing patterns keep their requested order', async (t) => {
  const { evidence } = fixture(t);
  write(evidence, 'found.log');

  assert.deepEqual(await collect(evidence, ['z.json', 'found.log', 'a.json']), {
    paths: ['found.log'],
    absent: ['z.json', 'a.json'],
  });
});

test('a literal bracket name is found by its exact name alongside what the class matches', async (t) => {
  const { evidence } = fixture(t);
  write(evidence, 'shot[1].png');
  assert.deepEqual(await collect(evidence, ['shot[1].png']), { paths: ['shot[1].png'], absent: [] });

  write(evidence, 'shot1.png');
  assert.deepEqual(await collect(evidence, ['shot[1].png']), { paths: ['shot1.png', 'shot[1].png'], absent: [] });
});

test('ranges and negated classes select by character', async (t) => {
  const { evidence } = fixture(t);
  for (const path of ['run-1.log', 'run-2.log', 'run-a.log']) write(evidence, path);

  assert.deepEqual(await collect(evidence, ['run-[!0-9].log']), { paths: ['run-a.log'], absent: [] });
  assert.deepEqual(await collect(evidence, ['run-[0-9].log']), { paths: ['run-1.log', 'run-2.log'], absent: [] });
});

test('** spans directories and paths are reported relative with forward slashes', async (t) => {
  const { evidence } = fixture(t);
  for (const path of ['shot.png', 'out/shot.png', 'out/a/b/shot.png']) write(evidence, path);

  assert.deepEqual(await collect(evidence, ['out/**/shot.png']), { paths: ['out/a/b/shot.png', 'out/shot.png'], absent: [] });
  assert.deepEqual((await collect(`${evidence}/`, ['**/shot.png'])).paths, ['out/a/b/shot.png', 'out/shot.png', 'shot.png']);
});

test('a backslash in a file name is not a directory separator', posixOnly, async (t) => {
  const { evidence } = fixture(t);
  write(evidence, 'logs\\d', 'backslash');
  write(evidence, 'logs/d', 'directory');

  const literal = await requiredArtifacts(evidence, ['logs\\d']);
  const nested = await requiredArtifacts(evidence, ['logs/d']);

  assert.deepEqual(literal.artifacts.map((artifact) => artifact.path), ['logs\\d']);
  assert.deepEqual(nested.artifacts.map((artifact) => artifact.path), ['logs/d']);
  assert.notEqual(literal.artifacts[0]?.sha256, nested.artifacts[0]?.sha256);
});

test('the digest is the SHA-256 of the file bytes and repeats across reads', async (t) => {
  const { evidence } = fixture(t);
  write(evidence, 'blob.bin', Uint8Array.from([0, 255, 254, 13, 10, 128]));
  write(evidence, 'empty.bin');
  const expected = {
    artifacts: [
      { path: 'blob.bin', sha256: 'c941553e3c5f10e58a21a31eb011614eac184ef80b8f411b806ab7b32d659558' },
      { path: 'empty.bin', sha256: emptySha },
    ],
    absent: [],
  };

  assert.deepEqual(await requiredArtifacts(evidence, ['*.bin']), expected);
  assert.deepEqual(await requiredArtifacts(evidence, ['*.bin']), expected);
});

test('a directory is not evidence even when its name matches', async (t) => {
  const { evidence } = fixture(t);
  mkdirSync(join(evidence, 'report.json'));

  assert.deepEqual(await collect(evidence, ['report.json', '*.json']), { paths: [], absent: ['report.json', '*.json'] });
});

test('symlinked files and directories inside the evidence are ignored', posixOnly, async (t) => {
  const { evidence, outside } = fixture(t);
  write(outside, 'secret.log', 'unrelated');
  write(outside, 'deep/secret.log', 'unrelated');
  write(evidence, 'own/real.log');
  symlinkSync(join(outside, 'secret.log'), join(evidence, 'file.log'));
  symlinkSync(outside, join(evidence, 'linked'));
  symlinkSync(outside, join(evidence, 'own', 'linked'));
  symlinkSync(join(outside, 'gone'), join(evidence, 'dangling.log'));

  assert.deepEqual(await collect(evidence, ['**/*.log', 'file.log', 'linked/secret.log', 'own/linked/deep/secret.log']), {
    paths: ['own/real.log'],
    absent: ['file.log', 'linked/secret.log', 'own/linked/deep/secret.log'],
  });
});

test('a symlink given as the evidence root is never walked', posixOnly, async (t) => {
  const { evidence, outside } = fixture(t);
  write(outside, 'secret.log', 'unrelated');
  const root = join(evidence, 'root');
  symlinkSync(outside, root);

  for (const dir of [root, `${root}/`, `${root}/.`]) {
    assert.deepEqual(await collect(dir, ['secret.log', '**/*']), { paths: [], absent: ['secret.log', '**/*'] });
  }
});

test('an empty or missing evidence directory leaves every glob absent', async (t) => {
  const { evidence } = fixture(t);

  for (const dir of [evidence, join(evidence, 'never-created')]) {
    assert.deepEqual(await collect(dir, ['b.log', 'a.log']), { paths: [], absent: ['b.log', 'a.log'] });
  }
});
