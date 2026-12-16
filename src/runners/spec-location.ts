import { createHash } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const DIGEST = /^[0-9a-f]{64}$/;
const MAX_COMPONENTS = 256;

function filePath(frame: string): string | undefined {
  if (frame.includes('\0')) return undefined;
  if (path.isAbsolute(frame)) return frame;
  if (!/^file:/i.test(frame)) return undefined;
  try {
    const url = new URL(frame);
    if (url.protocol !== 'file:' || url.search !== '' || url.hash !== '' || url.username !== '' || url.password !== '') return undefined;
    const localPath = fileURLToPath(url);
    return pathToFileURL(localPath).href === frame ? localPath : undefined;
  } catch {
    return undefined;
  }
}

function splitAbsolute(value: string): { readonly root: string; readonly parts: readonly string[] } | undefined {
  if (!path.isAbsolute(value) || value.includes('\0')) return undefined;
  const parsed = path.parse(value);
  const rest = value.slice(parsed.root.length);
  const parts = rest === '' ? [] : rest.split(path.sep);
  if (parts.some((part) => part === '' || part === '.' || part === '..')) return undefined;
  return { root: parsed.root, parts };
}

function digest(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

export function matchesSpecLocation(location: string, frame: string, workspaceDigest: string): boolean {
  if (typeof location !== 'string' || typeof frame !== 'string' || typeof workspaceDigest !== 'string') return false;
  if (!DIGEST.test(workspaceDigest) || location === '' || location.includes('\0')) return false;
  const actual = filePath(frame);
  if (actual === undefined) return false;
  const actualParts = splitAbsolute(actual);
  if (actualParts === undefined || actualParts.parts.length > MAX_COMPONENTS) return false;

  if (path.isAbsolute(location)) {
    const expectedParts = splitAbsolute(location);
    if (expectedParts === undefined || expectedParts.parts.length > MAX_COMPONENTS) return false;
    if (location !== actual) return false;
    for (let count = expectedParts.parts.length - 1; count >= 0; count -= 1) {
      const candidate = path.join(expectedParts.root, ...expectedParts.parts.slice(0, count));
      if (digest(candidate) === workspaceDigest) return true;
    }
    return false;
  }

  const components = location.split(path.sep);
  if (components.length > MAX_COMPONENTS || components.some((part) => part === '' || part === '.' || part === '..')) return false;
  if (components.length > actualParts.parts.length) return false;
  const offset = actualParts.parts.length - components.length;
  if (components.some((component, index) => component !== actualParts.parts[offset + index])) return false;
  const root = path.join(actualParts.root, ...actualParts.parts.slice(0, offset));
  return digest(root) === workspaceDigest;
}
