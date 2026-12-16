import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import { join } from 'node:path';
import type { ReproProof } from '../types.js';

const MAX_REPORT_BYTES = 1024 * 1024;
const strictUtf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

async function readReport(path: string): Promise<Buffer | undefined> {
  try {
    const before = await lstat(path, { bigint: true });
    if (!before.isFile() || before.size > BigInt(MAX_REPORT_BYTES)) return undefined;
    const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    try {
      const opened = await handle.stat({ bigint: true });
      if (!opened.isFile() || opened.dev !== before.dev || opened.ino !== before.ino
        || opened.size !== before.size || opened.size > BigInt(MAX_REPORT_BYTES)) return undefined;
      const bytes = Buffer.alloc(Number(opened.size));
      let length = 0;
      while (length < bytes.length) {
        const { bytesRead } = await handle.read(bytes, length, bytes.length - length, null);
        if (bytesRead === 0) break;
        length += bytesRead;
      }
      const [readStat, after] = await Promise.all([handle.stat({ bigint: true }), lstat(path, { bigint: true })]);
      if (!readStat.isFile() || readStat.dev !== opened.dev || readStat.ino !== opened.ino
        || readStat.size !== opened.size || BigInt(length) !== opened.size
        || !after.isFile() || after.dev !== readStat.dev || after.ino !== readStat.ino
        || after.size !== readStat.size) return undefined;
      return bytes.subarray(0, length);
    } finally {
      await handle.close();
    }
  } catch {
    return undefined;
  }
}

export async function readReproBaseline(
  artifactsDir: string,
  attempt: number,
  recorded: ReproProof,
): Promise<{ readonly stdout: string; readonly stderr: string } | undefined> {
  if (recorded === null || typeof recorded !== 'object'
    || !Number.isSafeInteger(attempt) || attempt <= 0
    || recorded.expectation !== 'fail'
    || !Number.isSafeInteger(recorded.exitCode)
    || recorded.exitCode <= 0
    || recorded.exitCode === 126
    || recorded.exitCode === 127
    || typeof recorded.stdoutDigest !== 'string'
    || !/^[0-9a-f]{64}$/.test(recorded.stdoutDigest)
    || typeof recorded.stderrDigest !== 'string'
    || !/^[0-9a-f]{64}$/.test(recorded.stderrDigest)) return undefined;

  const [stdout, stderr] = await Promise.all([
    readReport(join(artifactsDir, `repro-${attempt}.stdout`)),
    readReport(join(artifactsDir, `repro-${attempt}.stderr`)),
  ]);
  if (stdout === undefined || stderr === undefined
    || sha256Hex(stdout) !== recorded.stdoutDigest
    || sha256Hex(stderr) !== recorded.stderrDigest) return undefined;

  try {
    return { stdout: strictUtf8.decode(stdout), stderr: strictUtf8.decode(stderr) };
  } catch {
    return undefined;
  }
}
