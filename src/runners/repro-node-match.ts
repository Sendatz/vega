import { createHash } from 'node:crypto';
import { basename } from 'node:path/win32';
import type { ReproProof, TestExecutionEvidence } from '../types.js';
import { nodeReproMode } from '../core/repro-node-mode.js';
import { readReproBaseline } from './repro-baseline-report.js';
import { hasNodeTestEvidence, isNpmRepro, npmReportText, npmReproTargets, withoutNpmBanner } from './repro-npm-match.js';
import { nodeReproSpecTargets } from './repro-spec-targets.js';
import { nodeReproTapTargets } from './repro-tap-targets.js';
import { workspaceFiles } from './report-files.js';
import { classifyTestExecution } from './test-evidence.js';
import type { RecordedFailureMatch, ReproCommandOutput } from './work.js';

interface NodeReproMatchInput {
  readonly recorded: ReproProof;
  readonly artifactsDir: string;
  readonly attempt: number;
  readonly rerun: ReproCommandOutput;
  readonly cwd: string;
}

type ReadTargets = typeof nodeReproSpecTargets;
type Report = { readonly format: 'tap' | 'node-spec'; readonly status: 'success' | 'failure'; readonly names: readonly string[] };
// npm also accepts these spellings and abbreviations of install-test.
const INSTALL_TEST = /^(?:it|install(?:-t|T)(?:e(?:st?)?)?)$/;
// npm install-test prints this before the script banner when nothing had to be installed.
const UP_TO_DATE = /^(\r?\n)up to date in \d+m?s\1(?=\1> )/;
const strictUtf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

function digest(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

export function isNodeTestRepro(command: readonly string[]): boolean {
  const [executable = '', ...args] = command;
  return /^node(?:\.exe)?$/.test(basename(executable)) && nodeReproMode(args) === 'test';
}

function execution(exitCode: number, stdout: string, stderr: string, cwd: string): TestExecutionEvidence {
  return classifyTestExecution({ exitCode, stdout, stderr, workspace: { cwd, root: cwd } });
}

const directTargets: ReadTargets = (output, evidence, namesFile, workspaceDigest) => evidence.format === 'tap'
  ? nodeReproTapTargets(output, evidence, namesFile)
  : nodeReproSpecTargets(output, evidence, namesFile, workspaceDigest);

function report(
  output: string,
  evidence: TestExecutionEvidence,
  cwd: string,
  workspaceDigest: string | undefined,
  readTargets: ReadTargets,
): Report | undefined {
  const { format, status } = evidence;
  if (format !== 'tap' && format !== 'node-spec' || status !== 'failure' && status !== 'success') return undefined;
  const names = readTargets(output, evidence, workspaceFiles({ cwd, root: cwd }), workspaceDigest);
  return names === undefined ? undefined : { format, status, names };
}

function oneReport(
  stdout: string,
  stderr: string,
  exitCode: number,
  cwd: string,
  workspaceDigest: string | undefined,
  readTargets: ReadTargets,
): Report | undefined {
  const stdoutEvidence = execution(exitCode, stdout, '', cwd);
  const stderrEvidence = execution(exitCode, '', stderr, cwd);
  const stdoutReport = report(stdout, stdoutEvidence, cwd, workspaceDigest, readTargets);
  const stderrReport = report(stderr, stderrEvidence, cwd, workspaceDigest, readTargets);
  if ((stdoutReport === undefined) === (stderrReport === undefined)) return undefined;
  const selected = stdoutReport ?? stderrReport;
  if (selected === undefined) return undefined;
  const combined = execution(exitCode, stdout, stderr, cwd);
  if (combined.format !== selected.format || combined.status !== selected.status) return undefined;
  return selected;
}

function failureReport(...input: Parameters<typeof oneReport>): Report | undefined {
  const found = oneReport(...input);
  return found?.status === 'failure' && found.names.length > 0 ? found : undefined;
}

function strictOutput(output: ReproCommandOutput): { readonly stdout: string; readonly stderr: string } | undefined {
  if (output.stdoutTruncated || output.stderrTruncated
    || digest(output.stdout) !== output.run.stdoutDigest
    || digest(output.stderr) !== output.run.stderrDigest) return undefined;
  try {
    return { stdout: strictUtf8.decode(output.stdout), stderr: strictUtf8.decode(output.stderr) };
  } catch {
    return undefined;
  }
}

export function isUnreadableNodeFailure(output: ReproCommandOutput, cwd: string): boolean {
  const { command, exitCode, signal, timedOut, workspaceDigest } = output.run;
  if (exitCode === null || exitCode === 0 || exitCode === 126 || exitCode === 127
    || timedOut || signal !== undefined && signal !== null
    || !isNodeTestRepro(command)) return false;
  const text = strictOutput(output);
  return text === undefined
    || failureReport(text.stdout, text.stderr, exitCode, cwd, workspaceDigest, directTargets) === undefined;
}

function passesRecordedFailures(
  { recorded, rerun, cwd }: NodeReproMatchInput,
  baseline: { readonly stdout: string; readonly stderr: string },
  reportText: (stdout: string) => string,
  readTargets: ReadTargets,
): boolean {
  if (recorded.expectation !== 'fail'
    || !Number.isSafeInteger(recorded.exitCode)
    || recorded.exitCode <= 0 || recorded.exitCode === 126 || recorded.exitCode === 127
    || !Array.isArray(rerun.run.command)
    || rerun.run.command.length !== recorded.command.length
    || !rerun.run.command.every((part, index) => part === recorded.command[index])
    || rerun.run.isolated !== recorded.isolated
    || rerun.run.exitCode !== 0
    || rerun.run.signal !== undefined && rerun.run.signal !== null
    || rerun.run.timedOut) return false;

  const passing = strictOutput(rerun);
  if (passing === undefined) return false;
  const before = failureReport(reportText(baseline.stdout), baseline.stderr, recorded.exitCode, cwd, recorded.workspaceDigest, readTargets);
  const after = oneReport(reportText(passing.stdout), passing.stderr, 0, cwd, rerun.run.workspaceDigest, readTargets);
  if (before === undefined || after === undefined
    || after.status !== 'success' || before.format !== after.format) return false;
  const passed = new Set(after.names);
  return before.names.every((name) => passed.has(name));
}

export async function matchesNodeRepro(input: NodeReproMatchInput): Promise<boolean> {
  if (!isNodeTestRepro(input.recorded.command)) return false;
  const baseline = await readReproBaseline(input.artifactsDir, input.attempt, input.recorded);
  return baseline !== undefined && passesRecordedFailures(input, baseline, (stdout) => stdout, directTargets);
}

export function npmStdoutReport(command: readonly string[], stdout: string): string {
  const script = INSTALL_TEST.test(command[1] ?? '') ? stdout.replace(UP_TO_DATE, '') : stdout;
  return npmReportText(withoutNpmBanner(script) === script ? stdout : script);
}

export async function matchRecordedFailure(input: NodeReproMatchInput): Promise<RecordedFailureMatch | undefined> {
  if (isNodeTestRepro(input.recorded.command)) return matchesNodeRepro(input);
  if (!isNpmRepro(input.recorded.command)) return undefined;
  const baseline = await readReproBaseline(input.artifactsDir, input.attempt, input.recorded);
  if (baseline === undefined) return false;
  if (!hasNodeTestEvidence(baseline.stdout) && !hasNodeTestEvidence(baseline.stderr)) {
    const rerunHasNodeTest = [input.rerun.stdout, input.rerun.stderr].some((bytes) => hasNodeTestEvidence(bytes.toString('utf8')));
    return rerunHasNodeTest ? false : 'not-node';
  }
  return passesRecordedFailures(input, baseline, (stdout) => npmStdoutReport(input.recorded.command, stdout), npmReproTargets);
}
