import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { detectStack } from './stack-detector.js';

function fixture(t: TestContext): string {
  const root = mkdtempSync(join(tmpdir(), 'svega-stack-inputs-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function writeManifest(root: string, dependency: string): void {
  writeFileSync(join(root, 'package.json'), JSON.stringify({ dependencies: { [dependency]: '1.0.0' } }));
}

test('stack detection uses a loaded manifest only for the call that receives it', (t) => {
  const root = fixture(t);
  writeManifest(root, 'next');
  const preloaded = {
    rootEntries: readdirSync(root, { withFileTypes: true }),
    manifest: { dependencies: { next: '1.0.0' } },
  };
  writeManifest(root, '@nestjs/core');

  assert.equal(detectStack(root, preloaded), 'nextjs');
  assert.equal(detectStack(root), 'nestjs');
});

test('stack detection keeps a known missing manifest distinct from an omitted one', (t) => {
  const root = fixture(t);
  writeManifest(root, 'next');
  const rootEntries = readdirSync(root, { withFileTypes: true });

  assert.equal(detectStack(root, { rootEntries, manifest: undefined }), 'generic');
  assert.equal(detectStack(root, { rootEntries }), 'nextjs');
});

test('stack detection uses loaded root entries instead of listing the root again', (t) => {
  const root = fixture(t);
  const pubspec = join(root, 'pubspec.yaml');
  writeFileSync(pubspec, 'name: example\n');
  const rootEntries = readdirSync(root, { withFileTypes: true });
  rmSync(pubspec);

  assert.equal(detectStack(root, { rootEntries }), 'flutter');
  assert.equal(detectStack(root), 'generic');
});

test('stack detection ignores a loaded manifest when the loaded listing has no package.json', (t) => {
  const root = fixture(t);
  const rootEntries = readdirSync(root, { withFileTypes: true });
  writeManifest(root, 'next');

  assert.equal(detectStack(root, { rootEntries, manifest: { dependencies: { next: '1.0.0' } } }), 'generic');
  assert.equal(detectStack(root), 'nextjs');
});
