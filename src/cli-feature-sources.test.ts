import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { assertFeatureSources, prepareLandedSources } from './cli-feature-sources.js';
import { parsePackSource } from './core/pack-sources.js';
import type { PackRegistration, TrustStatus, TrustStore } from './types.js';

const pin = 'a'.repeat(64);

function fixture(): { readonly root: string; readonly outside: string; readonly store: TrustStore; cleanup: () => void } {
  const base = mkdtempSync(join(tmpdir(), 'svega-feature-sources-'));
  const root = join(base, 'repo');
  const outside = join(base, 'outside-pack');
  mkdirSync(root);
  mkdirSync(outside);
  writeFileSync(join(outside, 'svega-pack.json'), '{}');
  return {
    root,
    outside,
    store: { version: 1, repos: {}, trustedSources: [] },
    cleanup: () => rmSync(base, { recursive: true, force: true }),
  };
}

function registration(source: string, overrides: Partial<PackRegistration> = {}): PackRegistration {
  return { id: 'approved-pack', source, sha256: pin, addedAt: '', ...overrides };
}

async function validate(input: {
  readonly root: string;
  readonly status?: TrustStatus;
  readonly store: TrustStore;
  readonly overlayPacks?: readonly string[];
  readonly registrations?: readonly PackRegistration[];
}): Promise<void> {
  await assertFeatureSources({
    root: input.root,
    status: input.status ?? 'trusted',
    store: input.store,
    overlayPacks: input.overlayPacks ?? [],
    registrations: input.registrations ?? [],
  });
}

test('accepts a registered external pack trusted by its exact source', async (t) => {
  const data = fixture();
  t.after(data.cleanup);
  const snapshot = [readdirSync(data.root).sort(), readdirSync(data.outside).sort()];
  await validate({ root: data.root, store: { ...data.store, trustedSources: [data.outside] }, registrations: [registration(data.outside)] });
  assert.deepEqual([readdirSync(data.root).sort(), readdirSync(data.outside).sort()], snapshot);
});

test('accepts file sources trusted by absolute path or file URL', async (t) => {
  const data = fixture();
  t.after(data.cleanup);
  for (const source of [data.outside, pathToFileURL(data.outside).href]) {
    await validate({ root: data.root, store: { ...data.store, trustedSources: [data.outside] }, registrations: [registration(source)] });
  }
  const fileUrl = pathToFileURL(data.outside).href;
  await validate({ root: data.root, store: { ...data.store, trustedSources: [fileUrl] }, registrations: [registration(data.outside)] });
});

test('accepts wildcard source approval and rejects a source without approval', async (t) => {
  const data = fixture();
  t.after(data.cleanup);
  await validate({ root: data.root, store: { ...data.store, trustedSources: [`${data.outside.slice(0, -1)}*`] }, registrations: [registration(data.outside)] });
  await assert.rejects(validate({ root: data.root, store: data.store, registrations: [registration(data.outside)] }), /trust/i);
});

test('accepts an approved registered custom source by exact or wildcard approval', async (t) => {
  const data = fixture();
  t.after(data.cleanup);
  const source = 'example://team/policy';
  await validate({ root: data.root, store: { ...data.store, trustedSources: [source] }, registrations: [registration(source)] });
  await validate({ root: data.root, store: { ...data.store, trustedSources: ['example://team/*'] }, registrations: [registration(source)] });
  await assert.rejects(validate({ root: data.root, store: data.store, registrations: [registration(source)] }), /trust/i);
});

test('rejects changed and untrusted configuration before accepting external sources', async (t) => {
  const data = fixture();
  t.after(data.cleanup);
  for (const status of ['changed', 'untrusted'] as const) {
    await assert.rejects(validate({ root: data.root, status, store: { ...data.store, trustedSources: [data.outside] }, registrations: [registration(data.outside)] }), /configuration/i);
  }
});

test('requires trusted repository status for in-repo registrations, overlays, and symlink targets', async (t) => {
  const data = fixture();
  t.after(data.cleanup);
  const local = join(data.root, 'pack');
  mkdirSync(local);
  symlinkSync(local, join(data.outside, 'inside-link'));
  for (const source of [local, join(data.outside, 'inside-link')]) {
    await assert.rejects(validate({ root: data.root, status: 'not-needed', store: { ...data.store, trustedSources: [source] }, registrations: [registration(source)] }), /trusted/i);
  }
  await assert.rejects(validate({ root: data.root, status: 'not-needed', store: data.store, overlayPacks: ['approved-pack'], registrations: [registration(data.outside)] }), /trusted/i);
});

test('accepts a pinned in-repo pack and overlay when repository status is trusted', async (t) => {
  const data = fixture();
  t.after(data.cleanup);
  const local = join(data.root, 'pack');
  mkdirSync(local);
  await validate({ root: data.root, store: { ...data.store, trustedSources: ['./pack'] }, overlayPacks: ['local-pack'], registrations: [registration('./pack', { id: 'local-pack' })] });
  await validate({ root: data.root, store: { ...data.store, trustedSources: [local] }, registrations: [registration(local)] });
});

test('allows not-needed status only for approved external registrations without overlays', async (t) => {
  const data = fixture();
  t.after(data.cleanup);
  await validate({ root: data.root, status: 'not-needed', store: { ...data.store, trustedSources: [data.outside] }, registrations: [registration(data.outside)] });
  await assert.rejects(validate({ root: data.root, status: 'not-needed', store: { ...data.store, trustedSources: [data.outside] }, overlayPacks: ['approved-pack'], registrations: [registration(data.outside)] }), /trusted/i);
});

test('resolves relative file registrations once through the original root spelling', async (t) => {
  const data = fixture();
  t.after(data.cleanup);
  const originalRoot = join(data.root, 'original', 'repo');
  const sourceRoot = join(data.root, 'current');
  const external = join(data.root, 'repo', 'pack');
  const landed = join(data.root, 'landed');
  mkdirSync(originalRoot, { recursive: true });
  mkdirSync(external, { recursive: true });
  mkdirSync(join(landed, 'pack'), { recursive: true });
  mkdirSync(join(originalRoot, 'pack'));
  writeFileSync(join(originalRoot, 'pack', 'source'), 'original-repository-placeholder');
  writeFileSync(join(external, 'source'), 'approved-external-placeholder');
  writeFileSync(join(landed, 'pack', 'source'), 'landed-placeholder');
  symlinkSync(originalRoot, sourceRoot);

  for (const status of ['trusted', 'not-needed'] as const) {
    const input = {
      root: landed,
      status,
      store: { ...data.store, trustedSources: [external] },
      overlayPacks: [],
      registrations: [registration('file:../repo/pack')],
    };
    const prepared = await prepareLandedSources(input, sourceRoot);
    assert.equal(prepared.get('approved-pack')?.source, external);
    const parsed = parsePackSource(prepared.get('approved-pack')?.source ?? '', landed);
    assert.equal(parsed.kind, 'file');
    if (parsed.kind === 'file') assert.equal(parsed.path, external);
  }
});

test('rejects unknown overlay IDs and unpinned overlay paths', async (t) => {
  const data = fixture();
  t.after(data.cleanup);
  await assert.rejects(validate({ root: data.root, store: data.store, overlayPacks: ['missing-pack'] }), /overlay/i);
  await assert.rejects(validate({ root: data.root, store: data.store, overlayPacks: ['./pack'], registrations: [registration('./pack', { id: 'other-pack' })] }), /overlay/i);
});

test('rejects duplicate registration IDs and missing or malformed pins', async (t) => {
  const data = fixture();
  t.after(data.cleanup);
  const trusted = { ...data.store, trustedSources: [data.outside] };
  await assert.rejects(validate({ root: data.root, store: trusted, registrations: [registration(data.outside), registration(data.outside)] }), /duplicate/i);
  await assert.rejects(validate({ root: data.root, store: trusted, registrations: [{ id: 'approved-pack', source: data.outside, addedAt: '' }] }), /sha-?256/i);
  await assert.rejects(validate({ root: data.root, store: trusted, registrations: [registration(data.outside, { sha256: 'bad' })] }), /sha-?256/i);
});

test('reports source trust before reading a prior missing path', async (t) => {
  const data = fixture();
  t.after(data.cleanup);
  const missing = join(data.outside, 'missing-pack');
  const snapshot = [readdirSync(data.root).sort(), readdirSync(data.outside).sort()];
  await assert.rejects(validate({
    root: data.root,
    store: { ...data.store, trustedSources: [missing] },
    registrations: [registration(missing), registration('https://private-token.invalid/pack', { id: 'unapproved-pack' })],
  }), /trust/i);
  assert.deepEqual([readdirSync(data.root).sort(), readdirSync(data.outside).sort()], snapshot);
});

test('does not disclose source URIs, file content, or registration headers in errors', async (t) => {
  const data = fixture();
  t.after(data.cleanup);
  const source = 'custom:private-token-value';
  await assert.rejects(validate({
    root: data.root,
    store: data.store,
    registrations: [registration(source, { headers: { Authorization: 'header-secret-value' } })],
  }), (error: unknown) => error instanceof Error
    && !error.message.includes(source)
    && !error.message.includes('private-token-value')
    && !error.message.includes('header-secret-value'));
});
