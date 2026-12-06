import { posix } from 'node:path';
import type { BlockedCommandRule, GuardVerdict, ProtectedPathRule, ResolvedPolicySet, WithOrigin } from '../types.js';
import { matchesBlockedCommand, matchesProtectedPath, mergePolicyPacks } from './policy-pack.js';

const coreRules = mergePolicyPacks([]).blockedCommands;
const shellToken = /(?<redirect>\d*(?:&>>?|<<<|<<-?|>>|<>|>&|<&|>\|?|<))|(?<separator>[;&|()\n]+)|(?<space>[ \t\r]+)|(?<comment>#[^\n]*)|(?<word>(?:'[^']*'|"(?:\\[\s\S]|[^"\\])*"|\\[\s\S]|[^'"\s\\;&|()<>])+)|./gu;
const shellQuote = /'([^']*)'|"((?:\\[\s\S]|[^"\\])*)"|\\([\s\S])/g;

function unquote(word: string): string {
  return word.replace(shellQuote, (_match: string, single?: string, double?: string, escaped?: string) =>
    single ?? double?.replace(/\\([$`"\\])/g, '$1') ?? escaped ?? '');
}

function* shellCommands(command: string): Iterable<readonly string[]> {
  let words: string[] = [];
  let redirectTarget = false;
  for (const { groups } of command.matchAll(shellToken)) {
    if (groups?.separator) {
      if (words.length) yield words;
      words = [];
      redirectTarget = false;
    } else if (groups?.redirect) {
      redirectTarget = true;
    } else if (groups?.word) {
      if (!redirectTarget) words.push(unquote(groups.word));
      redirectTarget = false;
    }
  }
  if (words.length) yield words;
}

function skipOptions(words: readonly string[], start: number, withValue: readonly string[]): number {
  let index = start;
  let option = words[index];
  while (option?.startsWith('-') && option !== '-') {
    index += withValue.includes(option) ? 2 : 1;
    if (option === '--') break;
    option = words[index];
  }
  return index;
}

const shellPrefixes = new Set(['!', '{', 'if', 'then', 'elif', 'else', 'while', 'until', 'do']);
const wrappers: ReadonlyMap<string, readonly string[]> = new Map([
  ['command', []], ['exec', ['-a']], ['env', ['-u', '--unset', '-C', '--chdir']],
  ['sudo', ['-u', '--user', '-g', '--group', '-C', '--close-from', '-D', '--chdir']], ['time', []],
]);

function executableIndex(words: readonly string[]): number {
  let index = 0;
  for (let word = words[index]; word !== undefined; word = words[index]) {
    if (shellPrefixes.has(word) || /^[A-Za-z_]\w*=/.test(word)) {
      index++;
      continue;
    }
    const executable = posix.basename(word);
    const options = wrappers.get(executable);
    if (!options || (executable === 'command' && /^-[vV]$/.test(words[index + 1] ?? ''))) break;
    index = skipOptions(words, index + 1, options);
  }
  return index;
}

function isForcedPush(args: readonly string[]): boolean {
  const optionsWithValues = ['-o', '--push-option', '--exec', '--receive-pack', '--repo'];
  let options = true;
  for (let index = 0; index < args.length; index++) {
    const arg = args[index] ?? '';
    if (options && optionsWithValues.includes(arg)) {
      index++;
    } else if (options && arg === '--') {
      options = false;
    } else if (arg.startsWith('+') && arg.length > 1) {
      return true;
    } else if (options && /^(?:--force(?:-with-lease)?(?:=.*)?|-[a-zA-Z]*f[a-zA-Z]*)$/.test(arg)) {
      return true;
    }
  }
  return false;
}

const gitOptionsWithValues = ['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--config-env', '--super-prefix'];
const destructiveTerraform = new Set(['apply', 'destroy', 'import', 'state', 'taint']);

function coreRuleId(executable: string, words: readonly string[], index: number): string | undefined {
  if (executable === 'git') {
    const verbIndex = skipOptions(words, index + 1, gitOptionsWithValues);
    if (words[verbIndex] === 'push' && isForcedPush(words.slice(verbIndex + 1))) return 'core/no-force-push';
  } else if (executable === 'terraform') {
    const verbIndex = skipOptions(words, index + 1, ['-chdir']);
    if (destructiveTerraform.has(words[verbIndex] ?? '')) return 'core/no-destructive-terraform';
  }
  return undefined;
}

const shells = new Set(['sh', 'bash', 'dash', 'zsh', 'ksh']);
const shellOptionsWithValue = ['-o', '+o', '-O', '+O', '--rcfile', '--init-file'];

function shellScript(words: readonly string[], start: number): string | undefined {
  for (let index = start; index < words.length; index++) {
    const option = words[index] ?? '';
    if (option === '--' || !/^[-+]./.test(option)) break;
    if (/^-[a-zA-Z]*c[a-zA-Z]*$/.test(option)) return words[index + 1];
    if (shellOptionsWithValue.includes(option)) index++;
  }
  return undefined;
}

function findCoreRule(command: string): WithOrigin<BlockedCommandRule> | undefined {
  for (const words of shellCommands(command)) {
    const index = executableIndex(words);
    const executable = posix.basename(words[index] ?? '');
    const id = coreRuleId(executable, words, index);
    const rule = coreRules.find((candidate) => candidate.id === id);
    if (rule) return rule;
    const script = shells.has(executable) ? shellScript(words, index + 1) : undefined;
    const nested = script === undefined ? undefined : findCoreRule(script);
    if (nested) return nested;
  }
  return undefined;
}

function block(rule: WithOrigin<BlockedCommandRule | ProtectedPathRule>): GuardVerdict {
  return {
    action: 'block', reason: rule.reason, suggestedCommand: rule.suggestedCommand,
    ruleId: rule.id, origin: rule.origin, locked: rule.enforce === 'locked',
  };
}

function evaluateRules<T extends BlockedCommandRule | ProtectedPathRule>(
  rules: readonly WithOrigin<T>[] | undefined,
  matches: (rule: T) => boolean,
): GuardVerdict {
  let firstMatch: WithOrigin<T> | undefined;
  for (const rule of rules ?? []) {
    if (rule.disabled || !matches(rule)) continue;
    if (rule.enforce === 'locked') return block(rule);
    firstMatch ??= rule;
  }
  return firstMatch ? block(firstMatch) : { action: 'allow' };
}

export function evaluateBashCommand(command: string, policy?: ResolvedPolicySet): GuardVerdict {
  const normalized = command.replace(/\\\r?\n/g, '');
  const core = findCoreRule(normalized);
  if (core) return block(core);
  return evaluateRules(policy?.blockedCommands.filter((rule) => rule.origin.scope !== 'core'),
    (rule) => matchesBlockedCommand(rule, normalized));
}

export function evaluateWritePath(filePath: string, policy?: ResolvedPolicySet, repoRoot?: string): GuardVerdict {
  return evaluateRules(policy?.protectedPaths, (rule) => matchesProtectedPath(rule, filePath, repoRoot));
}
