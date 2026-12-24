import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { gunzipSync, gzipSync } from 'node:zlib';

const { auditTarball, packSimpleTarGzSync, runReleaseAudit }: {
  auditTarball: (tarballPath: string, findings: string[]) => number;
  packSimpleTarGzSync: (baseDir: string, entryName: string, tarballPath: string) => void;
  runReleaseAudit: (argv?: readonly string[]) => { readonly status: number; readonly stderr: string };
} = await import(new URL('../scripts/release-audit.mjs', import.meta.url).href);

function pack(t: TestContext, files: Readonly<Record<string, string>>, typeflags: Readonly<Record<string, string>> = {}): string {
  const scratch = mkdtempSync(join(tmpdir(), 'svega-audit-security-'));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  mkdirSync(join(scratch, 'package', 'dist'), { recursive: true });
  for (const [name, content] of Object.entries(files)) writeFileSync(join(scratch, 'package', name), content);
  const tarball = join(scratch, 'package.tgz');
  packSimpleTarGzSync(scratch, 'package', tarball);
  const archive = gunzipSync(readFileSync(tarball));
  for (const [name, typeflag] of Object.entries(typeflags)) {
    const offset = archive.indexOf(`package/${name}\0`);
    const header = archive.subarray(offset, offset + 512);
    header.write(typeflag, 156, 'latin1');
    header.fill(0x20, 148, 156);
    const sum = header.reduce((total, byte) => total + byte, 0);
    header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 'latin1');
  }
  writeFileSync(tarball, gzipSync(archive));
  return tarball;
}

const clean = { 'package.json': '{}\n', 'dist/index.js': 'export {};\n' };
const token = `ghp_${'a'.repeat(36)}`;
const homePath = `/${['Users', 'alice', 'private'].join('/')}/`;

test('accepts a clean minimal tarball', (t) => {
  const findings: string[] = [];
  assert.equal(auditTarball(pack(t, clean), findings), 2);
  assert.deepEqual(findings, []);
});

test('rejects links and special entries without extracting the tarball', (t) => {
  for (const typeflag of ['1', '2', '3', '4', '6']) {
    const findings: string[] = [];
    auditTarball(pack(t, { ...clean, 'dist/link.js': '' }, { 'dist/link.js': typeflag }), findings);
    assert.equal(findings.length, 1, typeflag);
    assert.match(findings[0] ?? '', /^tarball:dist\/link\.js:1 \[release\/disallowed-entry-type\] /);
  }
});

test('rejects a symlink that accompanies extended metadata without extracting the tarball', (t) => {
  const findings: string[] = [];
  auditTarball(pack(t, { ...clean, 'dist/a.pax': '', 'dist/link.js': '' }, { 'dist/a.pax': 'x', 'dist/link.js': '2' }), findings);
  assert.match(findings.join('\n'), /^tarball:dist\/link\.js:1 \[release\/disallowed-entry-type\] .*$/);
});

test('fails the release audit for a symlink entry', (t) => {
  const result = runReleaseAudit([pack(t, { ...clean, 'dist/link.js': '' }, { 'dist/link.js': '2' })]);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /tarball:dist\/link\.js:1 \[release\/disallowed-entry-type\]/);
});

test('reports NUL bytes once and still scans the remaining content for leaks', (t) => {
  const findings: string[] = [];
  auditTarball(pack(t, {
    ...clean,
    'dist/leak.js': `export {};\n\0const token = '${token.slice(0, 8)}\0${token.slice(8)}';\nconst home = '${homePath}';\n`,
  }), findings);
  assert.deepEqual(findings.map((finding) => finding.split('] ')[0]), [
    'tarball:dist/leak.js:2 [release/nul-byte',
    'tarball:dist/leak.js:2 [leak/github-token',
    'tarball:dist/leak.js:3 [leak/home-path-macos',
  ]);
});
