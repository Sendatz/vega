import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync, writeFileSync, type Dirent } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import type { StackId } from '../types.js';
import { detectStack } from './stack-detector.js';

const detect: (
  worktreeRoot: string,
  preloaded?: {
    readonly rootEntries?: readonly Dirent[] | undefined;
    readonly manifest?: Record<string, unknown> | undefined;
  },
) => StackId = detectStack;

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

  assert.equal(detect(root, preloaded), 'nextjs');
  assert.equal(detect(root), 'nestjs');
});

test('stack detection keeps a known missing manifest distinct from an omitted one', (t) => {
  const root = fixture(t);
  writeManifest(root, 'next');
  const rootEntries = readdirSync(root, { withFileTypes: true });

  assert.equal(detect(root, { rootEntries, manifest: undefined }), 'generic');
  assert.equal(detect(root, { rootEntries }), 'nextjs');
});

test('stack detection uses loaded root entries instead of listing the root again', (t) => {
  const root = fixture(t);
  const pubspec = join(root, 'pubspec.yaml');
  writeFileSync(pubspec, 'name: example\n');
  const rootEntries = readdirSync(root, { withFileTypes: true });
  rmSync(pubspec);

  assert.equal(detect(root, { rootEntries }), 'flutter');
  assert.equal(detect(root), 'generic');
});
