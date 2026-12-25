import { linkSync, symlinkSync } from 'node:fs';

export function linkNodeExecutable(target: string): void {
  try {
    symlinkSync(process.execPath, target, 'file');
  } catch {
    linkSync(process.execPath, target);
  }
}
