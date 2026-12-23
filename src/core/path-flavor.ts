import path, { posix, win32, type PlatformPath } from 'node:path';

const windowsAbsolute = /^(?:[A-Za-z]:[\\/]|\\\\)/;

export function pathApiFor(value: string): PlatformPath {
  if (windowsAbsolute.test(value)) return win32;
  return /^\/(?!\/)/.test(value) ? posix : path;
}
