import { createHash } from 'node:crypto';
import { win32 } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { pathApiFor } from '../core/path-flavor.js';

const DIGEST = /^[0-9a-f]{64}$/;
const MAX_COMPONENTS = 256;

function isAbsolute(value: string): boolean {
  return pathApiFor(value).isAbsolute(value);
}

function separator(value: string): string | RegExp {
  return pathApiFor(value) === win32 ? /[\\/]/ : '/';
}

function filePath(frame: string): string | undefined {
  if (frame.includes('\0')) return undefined;
  if (isAbsolute(frame)) return frame;
  if (!/^file:/i.test(frame)) return undefined;
  try {
    const url = new URL(frame);
    if (url.protocol !== 'file:' || url.search !== '' || url.hash !== '' || url.username !== '' || url.password !== '') return undefined;
    const windows = url.host !== '' || /^\/[A-Za-z]:\//.test(url.pathname);
    const localPath = fileURLToPath(url, { windows });
    return pathToFileURL(localPath, { windows }).href === frame ? localPath : undefined;
  } catch {
    return undefined;
  }
}

function splitAbsolute(value: string): { readonly root: string; readonly parts: readonly string[] } | undefined {
  if (!isAbsolute(value) || value.includes('\0')) return undefined;
  const parsed = pathApiFor(value).parse(value);
  const rest = value.slice(parsed.root.length);
  const parts = rest === '' ? [] : rest.split(separator(value));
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

  const { join } = pathApiFor(actual);
  if (isAbsolute(location)) {
    const expectedParts = splitAbsolute(location);
    if (expectedParts === undefined || expectedParts.parts.length > MAX_COMPONENTS) return false;
    if (location !== actual) return false;
    for (let count = expectedParts.parts.length - 1; count >= 0; count -= 1) {
      const candidate = join(expectedParts.root, ...expectedParts.parts.slice(0, count));
      if (digest(candidate) === workspaceDigest) return true;
    }
    return false;
  }

  const components = location.split(separator(actual));
  if (components.length > MAX_COMPONENTS || components.some((part) => part === '' || part === '.' || part === '..')) return false;
  if (components.length > actualParts.parts.length) return false;
  const offset = actualParts.parts.length - components.length;
  if (components.some((component, index) => component !== actualParts.parts[offset + index])) return false;
  const root = join(actualParts.root, ...actualParts.parts.slice(0, offset));
  return digest(root) === workspaceDigest;
}
