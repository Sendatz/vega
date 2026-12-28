import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { isFixedTestPair, sameFixedTests } from '../core/fixed-tests.js';
import type { ReproRun } from '../core/work.js';
import type { FixedTestPair, FixedTestResult, ResolvedPolicySet } from '../types.js';
import { isInside } from './generic.js';
import { workspaceFiles } from './report-files.js';
import { fixedTapInventory } from './repro-tap-targets.js';
import {
  checkReproCommandGuard,
  defaultWorkExecutor,
  runReproCommand,
  type ReproCommandOutput,
  type RunReproOptions,
} from './work.js';

const MAX_SOURCE_BYTES = 128 * 1024;

type Role = keyof FixedTestPair;

type FixedTestOptions = Omit<RunReproOptions, 'argv'> & {
  readonly paths: readonly [string, string];
  readonly policy?: ResolvedPolicySet;
  readonly recorded?: FixedTestPair;
};

interface Script {
  readonly role: Role;
  readonly path: string;
  readonly sourceDigest: string;
  readonly argv: readonly string[];
}

export class FixedTestError extends Error {}

function failure(role: Role, error: unknown): FixedTestError {
  if (error instanceof FixedTestError) return error;
  const detail = error instanceof Error ? error.message : String(error);
  return new FixedTestError(`The ${role} test could not run: ${detail}`, { cause: error });
}

function digestSource(path: string): string | undefined {
  try {
    const entry = lstatSync(path);
    if (!entry.isFile() || entry.nlink !== 1 || entry.size > MAX_SOURCE_BYTES || realpathSync.native(path) !== path) return undefined;
    const source = readFileSync(path);
    if (source.length === 0 || source.length > MAX_SOURCE_BYTES) return undefined;
    return createHash('sha256').update(source).digest('hex');
  } catch {
    return undefined;
  }
}

function isInGitWorktree(path: string): boolean {
  const parent = dirname(path);
  if (parent === path) return false;
  return lstatSync(join(parent, '.git'), { throwIfNoEntry: false }) !== undefined || isInGitWorktree(parent);
}

function prepare(role: Role, path: string, options: FixedTestOptions): Script {
  const refuse = (reason: string) => new FixedTestError(`The ${role} test ${reason}.`);
  try {
    if (resolve(path) !== path || !path.endsWith('.cjs') || /[\p{Cc}*?[\]{}]/u.test(path)) {
      throw refuse('must be one absolute, canonical .cjs path without wildcards');
    }
    const sourceDigest = digestSource(path);
    if (sourceDigest === undefined) {
      throw refuse(`must be a readable, unlinked regular file of 1 to ${MAX_SOURCE_BYTES} bytes at its canonical path`);
    }
    if (isInGitWorktree(path) || isInside(realpathSync.native(options.cwd), path)) {
      throw refuse('must be outside every Git worktree and the checkout');
    }
    const recorded = options.recorded?.[role];
    if (recorded !== undefined && (recorded.path !== path || recorded.sourceDigest !== sourceDigest)) {
      throw refuse('changed since the base run');
    }
    const argv = [process.execPath, '--permission', '--allow-fs-read=.', '--test-reporter=tap', path];
    const verdict = checkReproCommandGuard(argv, options.policy);
    if (verdict.action === 'block') throw refuse(`command is blocked (${verdict.ruleId ?? 'policy'}): ${verdict.reason}`);
    return { role, path, sourceDigest, argv };
  } catch (error) {
    throw failure(role, error);
  }
}

function assertUnchanged(scripts: readonly Script[]): void {
  for (const { role, path, sourceDigest } of scripts) {
    if (digestSource(path) !== sourceDigest) throw new FixedTestError(`The ${role} test source changed during the run.`);
  }
}

function readResult(script: Script, output: ReproCommandOutput, options: FixedTestOptions): FixedTestResult {
  const { role, path, sourceDigest } = script;
  const { run } = output;
  const refuse = (reason: string) => new FixedTestError(`The ${role} test ${reason}.`);
  if (run.timedOut) throw refuse('timed out');
  if (typeof run.signal === 'string') throw refuse(`was stopped by ${run.signal}`);
  if (output.stdoutTruncated || output.stderrTruncated) throw refuse('printed too much output');
  const { exitCode } = run;
  const namesFile = workspaceFiles({ cwd: options.cwd, root: options.cwd });
  const inventory = fixedTapInventory(output.stdout.toString('utf8'), output.execution, namesFile, exitCode);
  if (inventory === undefined || (exitCode !== 0 && exitCode !== 1)) {
    throw refuse(`did not produce a complete report of passing cases and assertion failures (exit ${exitCode})`);
  }
  const stage = options.recorded === undefined ? 'base' : 'head';
  const mustFail = stage === 'base' && role === 'requirement';
  if (mustFail && inventory.failed.length === 0) throw refuse('must fail at least one assertion on the base');
  if (!mustFail && inventory.failed.length > 0) {
    throw refuse(`failed on the ${stage}: ${inventory.failed.slice(0, 3).join('; ').slice(0, 300)}`);
  }
  return { path, sourceDigest, ...inventory, exitCode, stdoutDigest: run.stdoutDigest, stderrDigest: run.stderrDigest };
}

async function runScript(script: Script, scripts: readonly Script[], options: FixedTestOptions) {
  const { cwd, timeoutMs, scratchRoot, baseSha, isolated, executor = defaultWorkExecutor } = options;
  try {
    const output = await runReproCommand({
      argv: script.argv, cwd, env: {}, timeoutMs, scratchRoot, baseSha, isolated,
      executor: (command, args, settings) => {
        assertUnchanged(scripts);
        return executor(command, args, settings);
      },
    });
    assertUnchanged(scripts);
    return { output, result: readResult(script, output, options) };
  } catch (error) {
    throw failure(script.role, error);
  }
}

export async function runFixedTests(
  options: FixedTestOptions,
): Promise<ReproCommandOutput & { readonly run: ReproRun & { readonly fixedTests: FixedTestPair } }> {
  const { recorded, paths } = options;
  if (!options.isolated) throw new FixedTestError('Fixed tests require an isolated checkout.');
  if (recorded !== undefined && !isFixedTestPair(recorded, 'base')) {
    throw new FixedTestError('The recorded base result is not a valid fixed test pair.');
  }
  const existing = prepare('existing', paths[0], options);
  const requirement = prepare('requirement', paths[1], options);
  if (existing.path === requirement.path || existing.sourceDigest === requirement.sourceDigest) {
    throw new FixedTestError('The existing and requirement tests must be different files with different sources.');
  }
  const scripts = [existing, requirement];
  const first = await runScript(existing, scripts, options);
  const second = await runScript(requirement, scripts, options);
  const fixedTests = { existing: first.result, requirement: second.result };
  if (!isFixedTestPair(fixedTests, recorded === undefined ? 'base' : 'head')) {
    throw new FixedTestError('The existing and requirement tests must report valid, distinct case names.');
  }
  if (recorded !== undefined && !sameFixedTests(recorded, fixedTests)) {
    throw new FixedTestError('The reported test cases differ from the base run.');
  }
  return { ...second.output, run: { ...second.output.run, fixedTests } };
}
