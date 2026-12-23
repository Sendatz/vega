import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { assertFeatureSources, prepareLandedSources } from './cli-feature-sources.js';
import type { PackRegistration, TrustStore } from './types.js';

const pin = 'a'.repeat(64);

function fixture(): { readonly sourceRoot: string; readonly landed: string; readonly outside: string; readonly store: TrustStore; cleanup: () => void } {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), 'svega-landed-sources-')));
  const sourceRoot = join(base, 'source');
  const landed = join(base, 'landed');
  const outside = join(base, 'outside');
  mkdirSync(sourceRoot);
  mkdirSync(landed);
  mkdirSync(outside);
  writeFileSync(join(outside, 'svega-pack.json'), '{}');
  return { sourceRoot, landed, outside, store: { version: 1, repos: {}, trustedSources: [] }, cleanup: () => rmSync(base, { recursive: true, force: true }) };
}

function registration(source: string, overrides: Partial<PackRegistration> = {}): PackRegistration {
  return { id: 'approved-pack', source, sha256: pin, addedAt: '', ...overrides };
}

function input(root: string, store: TrustStore, registrations: readonly PackRegistration[], overlayPacks: readonly string[] = []) {
  return { root, status: 'trusted' as const, store, overlayPacks, registrations };
}

test('preserves assertFeatureSources behavior while preparing ordinary relative and absolute paths', async (t) => {
  const data = fixture();
  t.after(data.cleanup);
  mkdirSync(join(data.sourceRoot, 'pack'));
  mkdirSync(join(data.landed, 'pack'));
  const store = { ...data.store, trustedSources: ['./pack', join(data.sourceRoot, 'pack')] };
  await assertFeatureSources(input(data.sourceRoot, store, [registration('./pack', { id: 'relative' }), registration(join(data.sourceRoot, 'pack'), { id: 'absolute' })]));
  const prepared = await prepareLandedSources(input(data.landed, store, [registration('./pack', { id: 'relative' }), registration(join(data.sourceRoot, 'pack'), { id: 'absolute' })]), data.sourceRoot);
  assert.equal(prepared.get('relative')?.source, './pack');
  assert.equal(prepared.get('absolute')?.source, './pack');
});

test('maps a moved pack by its original repository-relative path after the old path is missing', async (t) => {
  const data = fixture();
  t.after(data.cleanup);
  mkdirSync(join(data.landed, 'packs', 'moved'), { recursive: true });
  const source = join(data.sourceRoot, 'packs', 'moved');
  const store = { ...data.store, trustedSources: [source] };
  const prepared = await prepareLandedSources(input(data.landed, store, [registration(source)]), data.sourceRoot);
  assert.equal(prepared.get('approved-pack')?.source, './packs/moved');
});

test('maps an external alias that points at the original repository', async (t) => {
  const data = fixture();
  t.after(data.cleanup);
  mkdirSync(join(data.sourceRoot, 'pack'));
  mkdirSync(join(data.landed, 'pack'));
  const alias = join(data.outside, 'repo-alias');
  symlinkSync(data.sourceRoot, alias);
  const source = join(alias, 'pack');
  const fileAlias = join(data.outside, 'pack-alias');
  symlinkSync(join(data.sourceRoot, 'pack'), fileAlias);
  const store = { ...data.store, trustedSources: [source, fileAlias] };
  const prepared = await prepareLandedSources(input(data.landed, store, [registration(source), registration(fileAlias, { id: 'file-alias' })]), data.sourceRoot);
  assert.equal(prepared.get('approved-pack')?.source, './pack');
  assert.equal(prepared.get('file-alias')?.source, './pack');
});

test('prefers a repository registration path when the original checkout replaced it with an internal symlink', async (t) => {
  const data = fixture();
  t.after(data.cleanup);
  mkdirSync(join(data.sourceRoot, 'replacement'));
  mkdirSync(join(data.landed, 'pack'));
  mkdirSync(join(data.landed, 'replacement'));
  symlinkSync(join(data.sourceRoot, 'replacement'), join(data.sourceRoot, 'pack'));
  const source = join(data.sourceRoot, 'pack');
  const store = { ...data.store, trustedSources: [source] };
  const prepared = await prepareLandedSources(input(data.landed, store, [registration(source)]), data.sourceRoot);
  assert.equal(prepared.get('approved-pack')?.source, './pack');
});

test('keeps external file sources bound to their original absolute path', async (t) => {
  const data = fixture();
  t.after(data.cleanup);
  const store = { ...data.store, trustedSources: [data.outside] };
  const prepared = await prepareLandedSources(input(data.landed, store, [registration(data.outside)]), data.sourceRoot);
  assert.equal(prepared.get('approved-pack')?.source, data.outside);
});

test('retains remote registration identities', async (t) => {
  const data = fixture();
  t.after(data.cleanup);
  const source = 'git+https://example.invalid/policy.git#ref=main';
  const store = { ...data.store, trustedSources: [source] };
  const prepared = await prepareLandedSources(input(data.landed, store, [registration(source)]), data.sourceRoot);
  assert.equal(prepared.get('approved-pack')?.source, source);
});

test('resolves external relative file sources against the original source root', async (t) => {
  const base = mkdtempSync(join(tmpdir(), 'svega-landed-relative-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const sourceRoot = join(base, 'old', 'source');
  const landed = join(base, 'temporary', 'M');
  const outside = join(base, 'old', 'external');
  const wrongOutside = join(base, 'temporary', 'external');
  mkdirSync(sourceRoot, { recursive: true });
  mkdirSync(landed, { recursive: true });
  mkdirSync(outside, { recursive: true });
  mkdirSync(wrongOutside, { recursive: true });
  const source = 'file:../external';
  const store = { version: 1 as const, repos: {}, trustedSources: [outside] };
  const prepared = await prepareLandedSources(input(landed, store, [registration(source)]), sourceRoot);
  assert.equal(prepared.get('approved-pack')?.source, outside);
  assert.notEqual(prepared.get('approved-pack')?.source, wrongOutside);
});

test('keeps replaced repository paths bound to the landed tree and registration metadata intact', async (t) => {
  const data = fixture();
  t.after(data.cleanup);
  const oldPath = join(data.sourceRoot, 'pack');
  mkdirSync(oldPath);
  mkdirSync(join(data.landed, 'pack'));
  writeFileSync(join(oldPath, 'old'), 'old');
  writeFileSync(join(data.landed, 'pack', 'new'), 'new');
  const original = registration(oldPath, { headers: { Authorization: 'opaque' }, lastSyncedAt: 'yesterday', scope: 'team' });
  const store = { ...data.store, trustedSources: [pathToFileURL(oldPath).href] };
  const prepared = await prepareLandedSources(input(data.landed, store, [original], [original.id]), data.sourceRoot);
  assert.deepEqual(prepared.get(original.id), { ...original, source: './pack' });
});

test('rejects missing pins and approvals against the original registration source', async (t) => {
  const data = fixture();
  t.after(data.cleanup);
  mkdirSync(join(data.landed, 'pack'));
  await assert.rejects(prepareLandedSources(input(data.landed, data.store, [{ id: 'approved-pack', source: './pack', addedAt: '' }]), data.sourceRoot), /sha-?256/i);
  await assert.rejects(prepareLandedSources(input(data.landed, data.store, [registration('./pack')]), data.sourceRoot), /trust/i);
});

test('rejects changed configuration and untrusted repository status', async (t) => {
  const data = fixture();
  t.after(data.cleanup);
  mkdirSync(join(data.landed, 'pack'));
  const store = { ...data.store, trustedSources: ['./pack'] };
  for (const status of ['changed', 'untrusted'] as const) {
    await assert.rejects(prepareLandedSources({ ...input(data.landed, store, [registration('./pack')]), status }, data.sourceRoot), /configuration/i);
  }
  await assert.rejects(prepareLandedSources({ ...input(data.landed, store, [registration('./pack')]), status: 'not-needed' }, data.sourceRoot), /trusted/i);
});

test('rejects a landed in-repository source whose symlink escapes the landed tree', async (t) => {
  const data = fixture();
  t.after(data.cleanup);
  symlinkSync(data.outside, join(data.landed, 'pack'));
  const store = { ...data.store, trustedSources: ['./pack'] };
  await assert.rejects(prepareLandedSources(input(data.landed, store, [registration('./pack')]), data.sourceRoot), /outside|validate/i);
});
