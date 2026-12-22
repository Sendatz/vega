import { mkdir, mkdtemp, rm } from 'node:fs/promises';

import { homedir } from 'node:os';

import { join } from 'node:path';

import type { TestContext } from 'node:test';

import { gzipSync } from 'node:zlib';

export const manifest = { version: 1, id: 'release', name: 'Release', scope: 'org' } as const;

export async function disposableDir(t: TestContext): Promise<string> {
  const cache = process.env.SVEGA_CACHE_DIR || join(process.env.XDG_CACHE_HOME || join(homedir(), '.cache'), 'svega');
  await mkdir(cache, { recursive: true });
  const dir = await mkdtemp(join(cache, 'policy-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

function ustarHeader(entryPath: string, isDir: boolean, size: number): Buffer {
  const name = Buffer.from(entryPath, 'utf8');
  if (name.length === 0 || name.length > 100) {
    throw new Error(`Tar fixture entry path exceeds 100 bytes: ${entryPath}`);
  }
  const header = Buffer.alloc(512, 0);
  name.copy(header, 0);
  header.write(isDir ? '0000755\0' : '0000644\0', 100, 'latin1');
  header.write('0000000\0', 108, 'latin1');
  header.write('0000000\0', 116, 'latin1');
  header.write(`${(isDir ? 0 : size).toString(8).padStart(11, '0')}\0`, 124, 'latin1');
  header.write(`${(0).toString(8).padStart(11, '0')}\0`, 136, 'latin1');
  header.fill(0x20, 148, 156);
  header[156] = isDir ? 0x35 : 0x30;
  header.write('ustar\0', 257, 'latin1');
  header.write('00', 263, 'latin1');
  header.write('root\0', 265, 'latin1');
  header.write('root\0', 297, 'latin1');
  header.write('0000000\0', 329, 'latin1');
  header.write('0000000\0', 337, 'latin1');
  let sum = 0;
  for (let i = 0; i < 512; i++) sum += header[i] ?? 0;
  header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 'latin1');
  return header;
}

export function buildPackageTarGz(files: Readonly<Record<string, string>>): Buffer {
  const blocks: Buffer[] = [ustarHeader('package/', true, 0)];
  for (const [entryPath, content] of Object.entries(files)) {
    const data = Buffer.from(content, 'utf8');
    blocks.push(ustarHeader(entryPath, false, data.length));
    if (data.length > 0) {
      blocks.push(data);
      const rem = data.length % 512;
      if (rem !== 0) blocks.push(Buffer.alloc(512 - rem, 0));
    }
  }
  blocks.push(Buffer.alloc(1024, 0));
  return gzipSync(Buffer.concat(blocks));
}
