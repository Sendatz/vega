import { execFileSync, execSync } from 'node:child_process';
import {
  existsSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const explicitTarball = process.argv[2] ? resolve(process.argv[2]) : undefined;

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

function isAllowedTarballPath(relPath) {
  if (FORBIDDEN_FILES.some((pattern) => pattern.test(relPath))) return false;
  if (ALLOWED_EXACT.has(relPath)) return true;
  return ALLOWED_PREFIXES.some((prefix) => relPath.startsWith(prefix));
}

function scanText(label, text, findings, rules = CONTENT_RULES) {
  if (text.includes('\0')) return;
  const lines = text.split(/\r?\n/);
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
      scanText(label, content, findings);
      if (dir === 'skills') scanText(label, content, findings, [RETIRED_PUN_RULE]);
    }
  }
  const retiredPunDocs = new Set(['README.md', 'README.ja.md', 'SECURITY.md', 'CHANGELOG.md']);
  for (const file of ['README.md', 'README.ja.md', 'CHANGELOG.md', 'SECURITY.md', 'CONTRIBUTING.md', 'package.json']) {
    const full = join(repoRoot, file);
    if (existsSync(full)) {
      const content = readFileSync(full, 'utf8');
      scanText(file, content, findings);
      if (retiredPunDocs.has(file)) scanText(file, content, findings, [RETIRED_PUN_RULE]);
    }
  }
  return version;
}

function auditTarball(tarballPath, findings) {
  const extractDir = mkdtempSync(join(tmpdir(), 'svega-audit-extract-'));
  try {
    const listed = execFileSync('tar', ['-tzf', tarballPath], { encoding: 'utf8' })
      .split(/\r?\n/)
      .map((entry) => entry.trim())
      .filter(Boolean);

    execFileSync('tar', ['-xzf', tarballPath, '-C', extractDir]);

    const files = [];
    for (const entry of listed) {
      const normalized = entry.replace(/^\.\//, '');
      const rel = normalized.startsWith('package/') ? normalized.slice('package/'.length) : normalized;
      if (!rel || rel.endsWith('/')) continue;
      const full = join(extractDir, normalized);
      if (!existsSync(full) || !statSync(full).isFile()) continue;
      files.push(rel);
      if (!isAllowedTarballPath(rel)) {
        findings.push(`tarball:${rel}:1 [release/disallowed-file] Disallowed file in tarball: ${rel}`);
      }
      const content = readFileSync(full, 'utf8');
      scanText(`tarball:${rel}`, content, findings);
      scanText(`tarball:${rel}`, content, findings, [RETIRED_PUN_RULE]);
    }
    return files.length;
  } finally {
    rmSync(extractDir, { recursive: true, force: true });
  }
}

const findings = [];
const version = auditRepoMetadata(findings);

let tempPackDir;
try {
  let tarballPath = explicitTarball;
  if (tarballPath === undefined) {
    execFileSync('npm', ['run', 'check'], { cwd: repoRoot, stdio: 'inherit' });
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
    for (const hit of findings) process.stderr.write(`${hit}\n`);
    process.stderr.write(`release-audit fail (${findings.length} findings)\n`);
    process.exit(1);
  }

  if (explicitTarball === undefined) {
    execFileSync(process.execPath, [join(repoRoot, 'scripts', 'tarball-smoke.mjs'), tarballPath], {
      cwd: repoRoot,
      stdio: 'inherit',
    });
  }

  process.stdout.write(`release-audit pass (${version}, ${fileCount} tarball files clean)\n`);
} finally {
  if (tempPackDir !== undefined) rmSync(tempPackDir, { recursive: true, force: true });
}
