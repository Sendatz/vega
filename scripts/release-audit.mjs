import { execFileSync, execSync } from 'node:child_process';
import {
  existsSync, lstatSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, posix, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { gunzipSync, gzipSync } from 'node:zlib';
import { execNpm } from './npm-exec.mjs';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const tarUtf8 = new TextDecoder('utf-8', { fatal: true });

const ALLOWED_EXACT = new Set([
  'package.json',
  'LICENSE',
  'README.md',
  'README.ja.md',
  'CONTRIBUTING.md',
  'SECURITY.md',
  'CHANGELOG.md',
]);
const ALLOWED_PREFIXES = ['bin/', 'dist/', 'skills/'];
const FORBIDDEN_FILES = [
  /\.test\.(?:js|ts|mjs|cjs|d\.ts)$/,
  /\.map$/,
  /(?:^|\/)\.env(?:\.|$)/,
];

const legacyTerms = [
  ['wis', 'mettac'].join(''),
  ['ever', 'forth'].join(''),
  ['ef', 'gate'].join(''),
  ['w', 'gate'].join(''),
];

const CONTENT_RULES = [
  {
    id: 'leak/home-path-macos',
    regex: /(?:^|[\s"'`=(])\/Users\/(?!<)[A-Za-z0-9._-]+\//,
    message: 'Absolute macOS home-directory path found',
  },
  {
    id: 'leak/home-path-linux',
    regex: /(?:^|[\s"'`=(])\/home\/(?!<)[A-Za-z0-9._-]+\//,
    message: 'Absolute Linux home-directory path found',
  },
  {
    id: 'leak/home-path-windows',
    regex: /(?:^|[\s"'`=(])[A-Za-z]:[/\\]Users[/\\](?!<)[A-Za-z0-9._-]+[/\\]/,
    message: 'Absolute Windows home-directory path found',
  },
  {
    id: 'leak/email',
    regex: /(?<![A-Za-z0-9._%+-/])[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+/,
    message: 'Undocumented email address found',
  },
  {
    id: 'leak/npm-token',
    regex: /\bnpm_[A-Za-z0-9]{36}\b/,
    message: 'npm token shape found',
  },
  {
    id: 'leak/github-token',
    regex: /\b(?:(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{22,})\b/,
    message: 'GitHub token shape found',
  },
  {
    id: 'leak/aws-key',
    regex: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/,
    message: 'AWS access-key ID shape found',
  },
  {
    id: 'leak/private-key',
    regex: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/,
    message: 'Private key header found',
  },
  {
    id: 'leak/legacy-brand',
    regex: new RegExp(`\\b(?:${legacyTerms.join('|')})\\b`, 'i'),
    message: 'Legacy or private brand reference found',
  },
];

const RETIRED_PUN_RULE = {
  id: 'release/retired-pun',
  regex: new RegExp(`\\b${['ket', 'chup'].join('')}\\b`, 'i'),
  message: 'Retired condiment pun found in release surface',
};
const RELEASE_SURFACE_RULES = [...CONTENT_RULES, RETIRED_PUN_RULE];
const TAR_METADATA_TYPES = new Set(['x', 'g', 'L', 'K']);

function isAllowedTarballPath(relPath) {
  if (FORBIDDEN_FILES.some((pattern) => pattern.test(relPath))) return false;
  if (ALLOWED_EXACT.has(relPath)) return true;
  return ALLOWED_PREFIXES.some((prefix) => relPath.startsWith(prefix));
}

function scanText(label, text, findings, rules) {
  const nulIndex = text.indexOf('\0');
  if (nulIndex !== -1) {
    findings.push(`${label}:${text.slice(0, nulIndex).split('\n').length} [release/nul-byte] NUL byte found in text content`);
  }
  const lines = text.replaceAll('\0', '').split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    for (const rule of rules) {
      if (rule.regex.test(line)) {
        findings.push(`${label}:${i + 1} [${rule.id}] ${rule.message}`);
      }
    }
  }
}

function collectFiles(dir) {
  const results = [];
  if (!existsSync(dir)) return results;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) results.push(...collectFiles(full));
    else if (entry.isFile()) results.push(full);
  }
  return results.sort();
}

function auditMarkdownLinks(fileName, findings) {
  const fullPath = join(repoRoot, fileName);
  if (!existsSync(fullPath)) {
    findings.push(`${fileName}:1 [release/missing-doc] Required document is missing`);
    return;
  }
  const text = readFileSync(fullPath, 'utf8');
  const lines = text.split(/\r?\n/);
  const linkPattern = /\[[^\]]*\]\(([^)\s]+)\)/g;
  for (let i = 0; i < lines.length; i++) {
    for (const match of lines[i].matchAll(linkPattern)) {
      const target = match[1];
      if (!target || /^(?:https?:|mailto:|#)/i.test(target)) continue;
      const cleanTarget = target.split('#', 1)[0];
      if (!cleanTarget) continue;
      const resolved = resolve(repoRoot, cleanTarget);
      if (!existsSync(resolved)) {
        findings.push(`${fileName}:${i + 1} [release/broken-link] Link target does not exist: ${target}`);
      }
    }
  }
}

function auditRepoMetadata(findings) {
  const pkg = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8'));
  const lock = JSON.parse(readFileSync(join(repoRoot, 'package-lock.json'), 'utf8'));
  const version = pkg.version;

  if (lock.version !== version) {
    findings.push(`package-lock.json:1 [release/version-mismatch] package-lock.json version (${lock.version}) != package.json version (${version})`);
  }
  if (lock.packages?.['']?.version !== version) {
    findings.push(`package-lock.json:1 [release/version-mismatch] package-lock.json packages[""].version (${lock.packages?.['']?.version}) != package.json version (${version})`);
  }

  const changelog = readFileSync(join(repoRoot, 'CHANGELOG.md'), 'utf8');
  const escapedVersion = version.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  if (!new RegExp(`^## \\[${escapedVersion}\\]`, 'm').test(changelog)) {
    findings.push(`CHANGELOG.md:1 [release/changelog-version] Missing heading "## [${version}]" in CHANGELOG.md`);
  }

  auditMarkdownLinks('README.md', findings);
  auditMarkdownLinks('README.ja.md', findings);

  for (const dir of ['skills', 'docs']) {
    for (const file of collectFiles(join(repoRoot, dir))) {
      const content = readFileSync(file, 'utf8');
      const label = relative(repoRoot, file);
      scanText(label, content, findings, dir === 'skills' ? RELEASE_SURFACE_RULES : CONTENT_RULES);
    }
  }
  const retiredPunDocs = new Set(['README.md', 'README.ja.md', 'SECURITY.md', 'CHANGELOG.md']);
  for (const file of ['README.md', 'README.ja.md', 'CHANGELOG.md', 'SECURITY.md', 'CONTRIBUTING.md', 'package.json']) {
    const full = join(repoRoot, file);
    if (existsSync(full)) {
      const content = readFileSync(full, 'utf8');
      scanText(file, content, findings, retiredPunDocs.has(file) ? RELEASE_SURFACE_RULES : CONTENT_RULES);
    }
  }
  return version;
}

function splitUstarPath(tarPath) {
  const full = Buffer.from(tarPath, 'utf8');
  if (full.length <= 100) return { name: full, prefix: Buffer.alloc(0) };
  for (let i = 0; i < tarPath.length; i++) {
    if (tarPath[i] !== '/') continue;
    const prefix = Buffer.from(tarPath.slice(0, i), 'utf8');
    const name = Buffer.from(tarPath.slice(i + 1), 'utf8');
    if (prefix.length > 0 && prefix.length <= 155 && name.length > 0 && name.length <= 100) {
      return { name, prefix };
    }
  }
  return undefined;
}

function buildUstarHeader(split, isDir, execBit, size, mtimeSec) {
  const header = Buffer.alloc(512, 0);
  split.name.copy(header, 0);
  header.write(isDir || execBit ? '0000755\0' : '0000644\0', 100, 'latin1');
  header.write('0000000\0', 108, 'latin1');
  header.write('0000000\0', 116, 'latin1');
  header.write(`${(isDir ? 0 : size).toString(8).padStart(11, '0')}\0`, 124, 'latin1');
  header.write(`${mtimeSec.toString(8).padStart(11, '0')}\0`, 136, 'latin1');
  header.fill(0x20, 148, 156);
  header[156] = isDir ? 0x35 : 0x30;
  header.write('ustar\0', 257, 'latin1');
  header.write('00', 263, 'latin1');
  header.write('root\0', 265, 'latin1');
  header.write('root\0', 297, 'latin1');
  header.write('0000000\0', 329, 'latin1');
  header.write('0000000\0', 337, 'latin1');
  split.prefix.copy(header, 345);
  let sum = 0;
  for (let i = 0; i < 512; i++) sum += header[i] ?? 0;
  header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 'latin1');
  return header;
}

export function packSimpleTarGzSync(baseDir, entryName, tarballPath) {
  const blocks = [];
  const walk = (currentPath, relPath) => {
    const st = lstatSync(currentPath);
    const mtimeSec = Math.min(0o77777777777, Math.max(0, Math.floor(st.mtimeMs / 1000)));
    if (st.isDirectory()) {
      const split = splitUstarPath(`${relPath}/`);
      if (!split) throw new Error(`Tar entry path too long: ${relPath}`);
      blocks.push(buildUstarHeader(split, true, true, 0, mtimeSec));
      const entries = readdirSync(currentPath, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
      for (const entry of entries) {
        walk(join(currentPath, entry.name), `${relPath}/${entry.name}`);
      }
    } else if (st.isFile()) {
      const split = splitUstarPath(relPath);
      if (!split) throw new Error(`Tar entry path too long: ${relPath}`);
      const data = readFileSync(currentPath);
      blocks.push(buildUstarHeader(split, false, (st.mode & 0o111) !== 0, data.length, mtimeSec));
      if (data.length > 0) {
        blocks.push(data);
        const rem = data.length % 512;
        if (rem !== 0) blocks.push(Buffer.alloc(512 - rem, 0));
      }
    } else {
      throw new Error(`Unsupported tar entry: ${currentPath}`);
    }
  };
  walk(join(baseDir, entryName), entryName);
  blocks.push(Buffer.alloc(1024, 0));
  writeFileSync(tarballPath, gzipSync(Buffer.concat(blocks)));
}

function readTarFieldUtf8(block, start, len) {
  const slice = block.subarray(start, start + len);
  const nul = slice.indexOf(0);
  const end = nul === -1 ? len : nul;
  try {
    return tarUtf8.decode(slice.subarray(0, end));
  } catch {
    return undefined;
  }
}

function parseTarOctalField(block, start, len) {
  if (((block[start] ?? 0) & 0x80) !== 0) return undefined;
  let raw = block.subarray(start, start + len).toString('latin1');
  raw = raw.replace(/[\0 ]+$/, '').replace(/^ +/, '');
  if (raw === '') return 0;
  if (!/^[0-7]+$/.test(raw)) return undefined;
  return Number.parseInt(raw, 8);
}

function tryReadSimpleTarGzEntriesSync(tarballPath, disallowedEntries) {
  const st = statSync(tarballPath, { throwIfNoEntry: false });
  if (!st?.isFile() || st.size > 16 * 1024 * 1024) return undefined;
  let archive;
  try {
    archive = gunzipSync(readFileSync(tarballPath), { maxOutputLength: 64 * 1024 * 1024 });
  } catch {
    return undefined;
  }
  if (archive.length === 0 || archive.length % 512 !== 0) return undefined;
  const entries = [];
  let hasExtendedMetadata = false;
  let offset = 0;
  while (offset + 512 <= archive.length) {
    const block = archive.subarray(offset, offset + 512);
    if (block.every((b) => b === 0)) break;
    const expectedSum = parseTarOctalField(block, 148, 8);
    if (expectedSum === undefined) return undefined;
    let unsignedSum = 8 * 0x20;
    let signedSum = 8 * 0x20;
    for (let i = 0; i < 512; i++) {
      if (i >= 148 && i < 156) continue;
      const b = block[i] ?? 0;
      unsignedSum += b;
      signedSum += (b << 24) >> 24;
    }
    if (unsignedSum !== expectedSum && signedSum !== expectedSum) return undefined;
    const size = parseTarOctalField(block, 124, 12);
    if (size === undefined || size < 0) return undefined;
    const dataStart = offset + 512;
    const dataEnd = dataStart + size;
    if (dataEnd > archive.length) return undefined;
    const nextOffset = dataStart + ((size + 511) & ~511);
    const typeflag = block[156] ?? 0;
    if (typeflag === 0x35) {
      if (size !== 0) return undefined;
      offset = nextOffset;
      continue;
    }
    if (TAR_METADATA_TYPES.has(String.fromCharCode(typeflag))) {
      hasExtendedMetadata = true;
      offset = nextOffset;
      continue;
    }
    const rawName = readTarFieldUtf8(block, 0, 100);
    if (!rawName) return undefined;
    let fullName = rawName;
    if (block.subarray(257, 262).toString('latin1') === 'ustar') {
      const prefix = readTarFieldUtf8(block, 345, 155);
      if (prefix === undefined) return undefined;
      if (prefix !== '') fullName = `${prefix}/${rawName}`;
    }
    if (typeflag !== 0 && typeflag !== 0x30) {
      disallowedEntries.push(fullName.replace(/[\x00-\x1f\x7f]/g, '?'));
      offset = nextOffset;
      continue;
    }
    if (fullName.includes('\\') || /[\x00-\x1f\x7f]/.test(fullName) || posix.isAbsolute(fullName) || fullName.split('/').includes('..')) {
      return undefined;
    }
    if (!fullName.endsWith('/')) {
      entries.push({ name: fullName, data: archive.subarray(dataStart, dataEnd) });
    }
    offset = nextOffset;
  }
  return hasExtendedMetadata ? undefined : entries;
}

function tarballLabel(entryName) {
  return entryName.replace(/^\.\//, '').replace(/^package\//, '');
}

function reportDisallowedEntry(entryName, findings) {
  const rel = tarballLabel(entryName);
  findings.push(`tarball:${rel}:1 [release/disallowed-entry-type] Only regular files and directories are allowed in tarball: ${rel}`);
}

function auditTarballFile(entryName, data, findings) {
  const rel = tarballLabel(entryName);
  if (!isAllowedTarballPath(rel)) {
    findings.push(`tarball:${rel}:1 [release/disallowed-file] Disallowed file in tarball: ${rel}`);
  }
  scanText(`tarball:${rel}`, data.toString('utf8'), findings, RELEASE_SURFACE_RULES);
}

function auditExtractedTree(dir, relDir, findings) {
  let fileCount = 0;
  for (const name of readdirSync(dir).sort()) {
    const full = join(dir, name);
    const rel = `${relDir}${name}`;
    const st = lstatSync(full);
    if (st.isDirectory()) {
      fileCount += auditExtractedTree(full, `${rel}/`, findings);
    } else if (st.isFile() && st.nlink === 1) {
      auditTarballFile(rel, readFileSync(full), findings);
      fileCount++;
    } else {
      reportDisallowedEntry(rel, findings);
    }
  }
  return fileCount;
}

export function auditTarball(tarballPath, findings) {
  const disallowedEntries = [];
  const inMemoryEntries = tryReadSimpleTarGzEntriesSync(tarballPath, disallowedEntries);
  for (const entryName of disallowedEntries) reportDisallowedEntry(entryName, findings);
  if (inMemoryEntries !== undefined) {
    for (const entry of inMemoryEntries) auditTarballFile(entry.name, entry.data, findings);
    return inMemoryEntries.length;
  }
  if (disallowedEntries.length > 0) return 0;

  const extractDir = mkdtempSync(join(tmpdir(), 'svega-audit-extract-'));
  try {
    execFileSync('tar', ['-xzf', tarballPath, '-C', extractDir]);
    return auditExtractedTree(extractDir, '', findings);
  } finally {
    rmSync(extractDir, { recursive: true, force: true });
  }
}

export function runReleaseAudit(argv = []) {
  const explicitTarball = argv[0] ? resolve(argv[0]) : undefined;
  const findings = [];
  const version = auditRepoMetadata(findings);

  let tempPackDir;
  try {
    let tarballPath = explicitTarball;
    if (tarballPath === undefined) {
      execNpm(['run', 'check'], { cwd: repoRoot, stdio: 'inherit' });
      tempPackDir = mkdtempSync(join(tmpdir(), 'svega-audit-pack-'));
      const [pack] = JSON.parse(execSync('npm pack --json', {
        cwd: repoRoot,
        encoding: 'utf8',
        env: { ...process.env, npm_config_pack_destination: tempPackDir },
      }));
      tarballPath = join(tempPackDir, 'package.tgz');
      renameSync(join(tempPackDir, pack.filename), tarballPath);
    }

    const fileCount = auditTarball(tarballPath, findings);

    if (findings.length > 0) {
      const stderr = `${findings.map((hit) => `${hit}\n`).join('')}release-audit fail (${findings.length} findings)\n`;
      return { status: 1, stdout: '', stderr };
    }

    if (explicitTarball === undefined) {
      execFileSync(process.execPath, [join(repoRoot, 'scripts', 'tarball-smoke.mjs'), tarballPath], {
        cwd: repoRoot,
        stdio: 'inherit',
      });
    }

    return {
      status: 0,
      stdout: `release-audit pass (${version}, ${fileCount} tarball files clean)\n`,
      stderr: '',
    };
  } finally {
    if (tempPackDir !== undefined) rmSync(tempPackDir, { recursive: true, force: true });
  }
}

function isDirectExecution() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
  }
}

if (isDirectExecution()) {
  const result = runReleaseAudit(process.argv.slice(2));
  if (result.stdout) process.stdout.write(result.stdout);
  if (result.stderr) process.stderr.write(result.stderr);
  if (result.status !== 0) process.exit(result.status);
}
