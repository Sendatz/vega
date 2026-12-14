import { lstat } from 'node:fs/promises';
import { sep } from 'node:path';
import type { NamesFile } from './report-files.js';

interface DirectNodeSpec {
  readonly executable: string;
  readonly args: readonly [string, string, string, string];
}

interface SpecReport {
  readonly nodeSpecFiles?: readonly string[];
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number;
}

const nodeOverrides = ['NODE_OPTIONS', 'NODE_TEST_CONTEXT', 'NODE_REPL_EXTERNAL_MODULE', 'NODE_CHANNEL_FD'];
const specCommand = /^'([^']+)' '--test' '--test-reporter=spec' '([^']+)' '([^']+)'$/;
const scriptName = /^\w[\w.-]*\.[cm]?js$/;
const multilineName = /^\w[\w. ()#✔-]*(?:\n[\w. ()#✔-]+)+$/;

function literalPair(files: readonly string[] | undefined) {
  if (files?.length !== 2) return undefined;
  const [first, second] = files;
  if (typeof first !== 'string' || typeof second !== 'string') return undefined;
  if (Buffer.byteLength(first) > 255 || Buffer.byteLength(second) > 255) return undefined;
  const [multiline, script] = first.includes('\n') ? [first, second] : [second, first];
  if (!scriptName.test(script) || !multilineName.test(multiline)) return undefined;
  return { first, second, multiline };
}

export function directNodeSpec(command: string, env: NodeJS.ProcessEnv): DirectNodeSpec | undefined {
  if (process.platform === 'win32' || nodeOverrides.some((key) => env[key] !== undefined)) return undefined;
  const [, executable, ...files] = specCommand.exec(command) ?? [];
  if (executable !== process.execPath) return undefined;
  const pair = literalPair(files);
  if (pair === undefined) return undefined;
  return { executable, args: ['--test', '--test-reporter=spec', pair.first, pair.second] };
}

export async function regularNodeSpec(
  command: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
): Promise<DirectNodeSpec | undefined> {
  const launch = directNodeSpec(command, env);
  if (launch === undefined) return undefined;
  for (const file of launch.args.slice(2)) {
    const entry = await lstat(`${cwd}${sep}${file}`).catch(() => undefined);
    if (!entry?.isFile()) return undefined;
  }
  return launch;
}

const time = String.raw`(?:0|[1-9]\d{0,15})(?:\.\d{1,16})?`;
const elapsed = String.raw` \(${time}ms\)`;
const fileTiming = new RegExp(`^${elapsed}$`);
const titlePoint = new RegExp(`^✔ [ -~]+${elapsed}$`);
const counts = '\nℹ tests 2\nℹ suites 0\nℹ pass 2\nℹ fail 0\nℹ cancelled 0\nℹ skipped 0\nℹ todo 0\n';
const footer = new RegExp(`${counts}(?:ℹ duration_ms ${time}\n)?$`);

function matchesReport(stdout: string, multiline: string): boolean {
  const end = footer.exec(stdout)?.index;
  if (end === undefined) return false;
  const points = stdout.slice(0, end);
  const label = `✔ ${multiline}`;
  const matches = (file: string, title: string) =>
    file.startsWith(label) && fileTiming.test(file.slice(label.length)) && titlePoint.test(title);
  const first = points.indexOf('\n');
  const last = points.lastIndexOf('\n');
  return matches(points.slice(0, last), points.slice(last + 1))
    || matches(points.slice(first + 1), points.slice(0, first));
}

export function selectedSpecFile(input: SpecReport, namesFile: NamesFile): string | undefined {
  if (input.exitCode !== 0 || input.stderr !== '' || input.stdout.length > 4096) return undefined;
  const pair = literalPair(input.nodeSpecFiles);
  if (pair === undefined || !matchesReport(input.stdout, pair.multiline)) return undefined;
  if (!namesFile(pair.first, false) || !namesFile(pair.second, false)) return undefined;
  return pair.multiline;
}
