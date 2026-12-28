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

export class FixedTestAssertionError extends FixedTestError {
  readonly results: FixedTestPair;

  constructor(message: string, results: FixedTestPair) {
    super(message);
    this.results = results;
  }
}

function refusal(role: Role, reason: string): FixedTestError {
  return new FixedTestError(`The ${role} test ${reason}.`);
}

function assertionRefusal(role: Role, stage: 'base' | 'head', failed: readonly string[]): FixedTestError {
  return refusal(role, `failed on the ${stage}: ${failed.slice(0, 3).join('; ').slice(0, 300)}`);
}

async function attempt<T>(role: Role, action: () => T | Promise<T>): Promise<T> {
  try {
    return await action();
  } catch (error) {
    if (error instanceof FixedTestError) throw error;
    const detail = error instanceof Error ? error.message : String(error);
    throw new FixedTestError(`The ${role} test could not run: ${detail}`, { cause: error });
  }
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
  if (resolve(path) !== path || !path.endsWith('.cjs') || /[\p{Cc}*?[\]{}]/u.test(path)) {
    throw refusal(role, 'must be one absolute, canonical .cjs path without wildcards');
  }
  const sourceDigest = digestSource(path);
  if (sourceDigest === undefined) {
    throw refusal(role, `must be a readable, unlinked regular file of 1 to ${MAX_SOURCE_BYTES} bytes at its canonical path`);
  }
  if (isInGitWorktree(path) || isInside(realpathSync.native(options.cwd), path)) {
    throw refusal(role, 'must be outside every Git worktree and the checkout');
  }
  const recorded = options.recorded?.[role];
  if (recorded !== undefined && (recorded.path !== path || recorded.sourceDigest !== sourceDigest)) {
    throw refusal(role, 'changed since the base run');
  }
  const argv = [process.execPath, '--permission', '--allow-fs-read=.', '--test-reporter=tap', path];
  const verdict = checkReproCommandGuard(argv, options.policy);
  if (verdict.action === 'block') {
    throw refusal(role, `command is blocked (${verdict.ruleId ?? 'policy'}): ${verdict.reason}`);
  }
  return { role, path, sourceDigest, argv };
}

function assertUnchanged(scripts: readonly Script[]): void {
  for (const { role, path, sourceDigest } of scripts) {
    if (digestSource(path) !== sourceDigest) throw refusal(role, 'source changed during the run');
  }
}

function readResult(script: Script, output: ReproCommandOutput, options: FixedTestOptions): FixedTestResult {
  const { role, path, sourceDigest } = script;
  const { exitCode, signal, timedOut, stdoutDigest, stderrDigest } = output.run;
  if (timedOut) throw refusal(role, 'timed out');
  if (typeof signal === 'string') throw refusal(role, `was stopped by ${signal}`);
  if (output.stdoutTruncated || output.stderrTruncated) throw refusal(role, 'printed too much output');
  const namesFile = workspaceFiles({ cwd: options.cwd, root: options.cwd });
  const inventory = fixedTapInventory(output.stdout.toString('utf8'), output.execution, namesFile, exitCode);
  if (inventory === undefined || (exitCode !== 0 && exitCode !== 1)) {
    throw refusal(role, `did not produce a complete report of passing cases and assertion failures (exit ${exitCode})`);
  }
  const { recorded } = options;
  const stage = recorded === undefined ? 'base' : 'head';
  const mustFail = stage === 'base' && role === 'requirement';
  if (mustFail && inventory.failed.length === 0) throw refusal(role, 'must fail at least one assertion on the base');
  const result: FixedTestResult = { path, sourceDigest, ...inventory, exitCode, stdoutDigest, stderrDigest };
  const comparable = recorded !== undefined && sameFixedTests(recorded, { ...recorded, [role]: result });
  if (!mustFail && !comparable && inventory.failed.length > 0) throw assertionRefusal(role, stage, inventory.failed);
  return result;
}

async function runScript(script: Script, scripts: readonly Script[], options: FixedTestOptions) {
  const { executor = defaultWorkExecutor } = options;
  const output = await runReproCommand({
    ...options,
    argv: script.argv,
    env: {},
    executor: (command, args, settings) => {
      assertUnchanged(scripts);
      return executor(command, args, settings);
    },
  });
  assertUnchanged(scripts);
  return { output, result: readResult(script, output, options) };
}

export async function runFixedTests(
  options: FixedTestOptions,
): Promise<ReproCommandOutput & { readonly run: ReproRun & { readonly fixedTests: FixedTestPair } }> {
  const { recorded, paths } = options;
  if (!options.isolated) throw new FixedTestError('Fixed tests require an isolated checkout.');
  if (recorded !== undefined && !isFixedTestPair(recorded, 'base')) {
    throw new FixedTestError('The recorded base result is not a valid fixed test pair.');
  }
  const existing = await attempt('existing', () => prepare('existing', paths[0], options));
  const requirement = await attempt('requirement', () => prepare('requirement', paths[1], options));
  if (existing.path === requirement.path || existing.sourceDigest === requirement.sourceDigest) {
    throw new FixedTestError('The existing and requirement tests must be different files with different sources.');
  }
  const scripts = [existing, requirement];
  const first = await attempt('existing', () => runScript(existing, scripts, options));
  const second = await attempt('requirement', () => runScript(requirement, scripts, options));
  const fixedTests = { existing: first.result, requirement: second.result };
  if (recorded !== undefined) {
    if (!sameFixedTests(recorded, fixedTests)) {
      throw new FixedTestError('The reported test cases differ from the base run.');
    }
    const failures = scripts.flatMap(({ role }) => {
      const { failed } = fixedTests[role];
      return failed.length > 0 ? [assertionRefusal(role, 'head', failed).message] : [];
    });
    if (failures.length > 0) throw new FixedTestAssertionError(failures.join(' '), fixedTests);
  }
  if (!isFixedTestPair(fixedTests, recorded === undefined ? 'base' : 'head')) {
    throw new FixedTestError('The existing and requirement tests must report valid, distinct case names.');
  }
  return { ...first.output, run: { ...first.output.run, fixedTests } };
}
