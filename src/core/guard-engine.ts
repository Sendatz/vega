import { posix } from 'node:path';
import type { BlockedCommandRule, GuardVerdict, ProtectedPathRule, ResolvedPolicySet, WithOrigin } from '../types.js';
import { matchesBlockedCommand, matchesProtectedPath, mergePolicyPacks } from './policy-pack.js';

export type PullRequestSelector =
  | { readonly type: 'number'; readonly number: number }
  | { readonly type: 'branch'; readonly branch: string }
  | { readonly type: 'current' };

export interface PushTarget {
  readonly source?: string;
  readonly destination: string;
  readonly delete: boolean;
}

export type LandingIntent =
  | {
      readonly kind: 'pr-merge';
      readonly selector: PullRequestSelector;
      readonly repo?: string;
      readonly gitDir?: string;
    }
  | {
      readonly kind: 'push';
      readonly remote?: string;
      readonly targets: readonly PushTarget[];
      readonly everyBranch: boolean;
      readonly usesUpstream: boolean;
      readonly gitDir?: string;
    };

const coreRules = mergePolicyPacks([]).blockedCommands;
const shellToken = /(?<redirect>\d*(?:&>>?|<<<|<<-?|>>|<>|>&|<&|>\|?|<))|(?<separator>[;&|()\n]+)|(?<space>[ \t\r]+)|(?<comment>#(?!\d+(?:$|\s|[;&|()]))[^\n]*)|(?<word>(?:'[^']*'|"(?:\\[\s\S]|[^"\\])*"|\\[\s\S]|[^'"\s\\;&|()<>])+)|./gu;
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

const MAX_NESTED_SHELLS = 8;

function* commandCandidates(command: string, depth = 0): Iterable<string> {
  yield command;
  for (const words of shellCommands(command)) {
    yield words.join(' ');
    const index = executableIndex(words);
    const executable = words[index];
    if (executable === undefined) continue;
    yield words.slice(index).join(' ');
    const script = shells.has(posix.basename(executable)) ? shellScript(words, index + 1) : undefined;
    if (script !== undefined && depth < MAX_NESTED_SHELLS) yield* commandCandidates(script, depth + 1);
  }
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

const gitPushOptionsWithValues = ['-o', '--push-option', '--exec', '--receive-pack', '--repo'];
const ghPrMergeOptionsWithValues = ['-R', '--repo', '-t', '--subject', '-b', '--body', '-F', '--body-file', '--match-head-commit', '--author-email'];
const ghApiOptionsWithValues = ['-X', '--method', '-H', '--header', '-f', '--raw-field', '-F', '--field', '--input', '-q', '--jq', '-t', '--template', '--cache', '--hostname', '-p', '--preview'];
const semverTagName = /^v\d+\.\d+(?:\.\d+)?(?:[-+][A-Za-z0-9._-]+)?$/;
const prUrlPattern = /^https?:\/\/[^/]+\/([^/]+\/[^/]+)\/pull\/(\d+)(?:[/?#].*)?$/;
const prMergeApiPattern = /^repos\/([^/]+\/[^/]+)\/pulls\/(\d+)\/merge\/?(?:[?#].*)?$/;

function stripHeadsPrefix(ref: string): string {
  return ref.startsWith('refs/heads/') ? ref.slice('refs/heads/'.length) : ref;
}

function isTagRefspec(ref: string): boolean {
  return ref.startsWith('refs/tags/') || semverTagName.test(ref);
}

function parseGitCommand(words: readonly string[], start: number): { readonly subcommand?: string; readonly rest: readonly string[]; readonly gitDir?: string } {
  let index = start;
  let gitDir: string | undefined;
  while (index < words.length) {
    const token = words[index] ?? '';
    if (token === '--') {
      index++;
      break;
    }
    if (!token.startsWith('-') || token === '-') break;
    if (token === '-C') {
      const next = words[index + 1];
      if (next !== undefined) gitDir = gitDir === undefined ? next : posix.join(gitDir, next);
      index += 2;
      continue;
    }
    if (token.startsWith('-C') && token.length > 2) {
      const next = token.slice(2);
      gitDir = gitDir === undefined ? next : posix.join(gitDir, next);
      index++;
      continue;
    }
    if (gitOptionsWithValues.includes(token)) {
      index += 2;
      continue;
    }
    index++;
  }
  const subcommand = words[index];
  return {
    ...(subcommand === undefined ? {} : { subcommand }),
    rest: words.slice(index + 1),
    ...(gitDir === undefined ? {} : { gitDir }),
  };
}

function parseGitPushIntent(args: readonly string[], gitDir?: string): LandingIntent | undefined {
  let remote: string | undefined;
  let deleteFlag = false;
  let everyBranch = false;
  let tagsOnly = false;
  let dryRun = false;
  let parsingOptions = true;
  const positionals: string[] = [];

  for (let i = 0; i < args.length; i++) {
    const arg = args[i] ?? '';
    if (parsingOptions && arg === '--') {
      parsingOptions = false;
      continue;
    }
    if (parsingOptions && arg.startsWith('-') && arg !== '-') {
      if (arg === '-h' || arg === '--help') return undefined;
      if (arg === '-n' || arg === '--dry-run') {
        dryRun = true;
        continue;
      }
      if (arg === '--no-dry-run') {
        dryRun = false;
        continue;
      }
      if (arg === '--repo') {
        remote = args[++i];
        continue;
      }
      if (arg.startsWith('--repo=')) {
        remote = arg.slice('--repo='.length);
        continue;
      }
      if (gitPushOptionsWithValues.includes(arg)) {
        i++;
        continue;
      }
      if (arg === '-d' || arg === '--delete') {
        deleteFlag = true;
        continue;
      }
      if (arg === '--all' || arg === '--branches' || arg === '--mirror') {
        everyBranch = true;
        continue;
      }
      if (arg === '--tags') {
        tagsOnly = true;
        continue;
      }
      if (!arg.startsWith('--')) {
        for (let k = 1; k < arg.length; k++) {
          const flag = arg[k];
          if (flag === 'o') break;
          if (flag === 'h') return undefined;
          if (flag === 'n') dryRun = true;
          if (flag === 'd') deleteFlag = true;
        }
      }
      continue;
    }
    positionals.push(arg);
  }

  if (dryRun) return undefined;

  let refspecs: readonly string[];
  if (remote === undefined) {
    remote = positionals[0];
    refspecs = positionals.slice(1);
  } else {
    refspecs = positionals;
  }

  if (everyBranch) {
    return {
      kind: 'push',
      ...(remote === undefined ? {} : { remote }),
      targets: [],
      everyBranch: true,
      usesUpstream: false,
      ...(gitDir === undefined ? {} : { gitDir }),
    };
  }

  if (refspecs.length === 0) {
    if (tagsOnly) return undefined;
    return {
      kind: 'push',
      ...(remote === undefined ? {} : { remote }),
      targets: [],
      everyBranch: false,
      usesUpstream: true,
      ...(gitDir === undefined ? {} : { gitDir }),
    };
  }

  const targets: PushTarget[] = [];
  for (let i = 0; i < refspecs.length; i++) {
    const raw = refspecs[i] ?? '';
    if (raw === 'tag' && i + 1 < refspecs.length) {
      i++;
      continue;
    }
    const cleaned = raw.startsWith('+') ? raw.slice(1) : raw;
    if (!cleaned) continue;
    if (deleteFlag) {
      if (isTagRefspec(cleaned)) continue;
      targets.push({ destination: stripHeadsPrefix(cleaned), delete: true });
      continue;
    }
    const colon = cleaned.indexOf(':');
    if (colon !== -1) {
      const source = cleaned.slice(0, colon);
      const destination = cleaned.slice(colon + 1);
      if (!destination || destination.startsWith('refs/tags/') || source.startsWith('refs/tags/')) continue;
      if (source === '') {
        if (isTagRefspec(destination)) continue;
        targets.push({ destination: stripHeadsPrefix(destination), delete: true });
      } else {
        targets.push({ source, destination: stripHeadsPrefix(destination), delete: false });
      }
      continue;
    }
    if (isTagRefspec(cleaned)) continue;
    targets.push({ source: cleaned, destination: stripHeadsPrefix(cleaned), delete: false });
  }

  if (targets.length === 0) return undefined;
  return {
    kind: 'push',
    ...(remote === undefined ? {} : { remote }),
    targets,
    everyBranch: false,
    usesUpstream: false,
    ...(gitDir === undefined ? {} : { gitDir }),
  };
}

function parseGhPrMerge(args: readonly string[], initialRepo?: string): LandingIntent | undefined {
  let repo = initialRepo;
  let parsingOptions = true;
  let target: string | undefined;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i] ?? '';
    if (parsingOptions && arg === '--') {
      parsingOptions = false;
      continue;
    }
    if (parsingOptions && arg.startsWith('-') && arg !== '-') {
      if (arg === '-h' || arg === '--help') return undefined;
      if (arg === '-R' || arg === '--repo') {
        repo = args[++i];
        continue;
      }
      if (arg.startsWith('--repo=')) {
        repo = arg.slice('--repo='.length);
        continue;
      }
      if (arg.startsWith('-R') && arg.length > 2) {
        repo = arg.slice(2);
        continue;
      }
      if (ghPrMergeOptionsWithValues.includes(arg)) {
        i++;
        continue;
      }
      continue;
    }
    target ??= arg;
  }

  if (target === undefined) {
    return { kind: 'pr-merge', selector: { type: 'current' }, ...(repo === undefined ? {} : { repo }) };
  }
  const numberMatch = /^#?(\d+)$/.exec(target);
  if (numberMatch?.[1] !== undefined) {
    const prNumber = Number(numberMatch[1]);
    if (Number.isSafeInteger(prNumber) && prNumber > 0) {
      return { kind: 'pr-merge', selector: { type: 'number', number: prNumber }, ...(repo === undefined ? {} : { repo }) };
    }
  }
  const urlMatch = prUrlPattern.exec(target);
  if (urlMatch?.[1] !== undefined && urlMatch[2] !== undefined) {
    const prNumber = Number(urlMatch[2]);
    const effectiveRepo = repo ?? urlMatch[1];
    return { kind: 'pr-merge', selector: { type: 'number', number: prNumber }, repo: effectiveRepo };
  }
  return { kind: 'pr-merge', selector: { type: 'branch', branch: target }, ...(repo === undefined ? {} : { repo }) };
}

function parseGhApi(args: readonly string[]): LandingIntent | undefined {
  let method: string | undefined;
  let endpoint: string | undefined;
  let parsingOptions = true;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i] ?? '';
    if (parsingOptions && arg === '--') {
      parsingOptions = false;
      continue;
    }
    if (parsingOptions && arg.startsWith('-') && arg !== '-') {
      if (arg === '-h' || arg === '--help') return undefined;
      if (arg === '-X' || arg === '--method') {
        method = args[++i];
        continue;
      }
      if (arg.startsWith('--method=')) {
        method = arg.slice('--method='.length);
        continue;
      }
      if (arg.startsWith('-X') && arg.length > 2) {
        method = arg.slice(2);
        continue;
      }
      if (ghApiOptionsWithValues.includes(arg)) {
        i++;
        continue;
      }
      continue;
    }
    endpoint ??= arg;
  }

  if (method?.toUpperCase() !== 'PUT' || endpoint === undefined) return undefined;
  const normalized = endpoint.replace(/^https?:\/\/[^/]+(?:\/api\/v3)?\/+/i, '').replace(/^\/+/, '');
  const match = prMergeApiPattern.exec(normalized);
  if (match?.[1] === undefined || match[2] === undefined) return undefined;
  const prNumber = Number(match[2]);
  if (!Number.isSafeInteger(prNumber) || prNumber <= 0) return undefined;
  const rawRepo = match[1];
  const concreteRepo = rawRepo.includes('{') || rawRepo.includes(':') ? undefined : rawRepo;
  return {
    kind: 'pr-merge',
    selector: { type: 'number', number: prNumber },
    ...(concreteRepo === undefined ? {} : { repo: concreteRepo }),
  };
}

function parseGhIntent(words: readonly string[], start: number): LandingIntent | undefined {
  let repo: string | undefined;
  let i = start;
  while (i < words.length) {
    const token = words[i] ?? '';
    if (token === '-h' || token === '--help') return undefined;
    if (token === '-R' || token === '--repo') {
      repo = words[i + 1];
      i += 2;
      continue;
    }
    if (token.startsWith('--repo=')) {
      repo = token.slice('--repo='.length);
      i++;
      continue;
    }
    if (token.startsWith('-R') && token.length > 2) {
      repo = token.slice(2);
      i++;
      continue;
    }
    if (token.startsWith('-')) {
      i++;
      continue;
    }
    break;
  }
  const group = words[i];
  if (group === 'pr') {
    let j = i + 1;
    while (j < words.length) {
      const token = words[j] ?? '';
      if (token === '-h' || token === '--help') return undefined;
      if (token === '-R' || token === '--repo') {
        repo = words[j + 1];
        j += 2;
        continue;
      }
      if (token.startsWith('--repo=')) {
        repo = token.slice('--repo='.length);
        j++;
        continue;
      }
      if (token.startsWith('-R') && token.length > 2) {
        repo = token.slice(2);
        j++;
        continue;
      }
      if (token.startsWith('-')) {
        j++;
        continue;
      }
      break;
    }
    if (words[j] !== 'merge') return undefined;
    return parseGhPrMerge(words.slice(j + 1), repo);
  }
  if (group === 'api') {
    return parseGhApi(words.slice(i + 1));
  }
  return undefined;
}

export function detectLandingCommands(command: string): readonly LandingIntent[] {
  const normalized = command.replace(/\\\r?\n/g, '');
  const intents: LandingIntent[] = [];
  for (const words of shellCommands(normalized)) {
    const index = executableIndex(words);
    const executable = posix.basename(words[index] ?? '');
    if (executable === 'git') {
      const parsed = parseGitCommand(words, index + 1);
      if (parsed.subcommand === 'push') {
        const intent = parseGitPushIntent(parsed.rest, parsed.gitDir);
        if (intent !== undefined) intents.push(intent);
      }
    } else if (executable === 'gh') {
      const intent = parseGhIntent(words, index + 1);
      if (intent !== undefined) intents.push(intent);
    } else if (shells.has(executable)) {
      const script = shellScript(words, index + 1);
      if (script !== undefined) intents.push(...detectLandingCommands(script));
    }
  }
  return intents;
}

export function evaluateBashCommand(command: string, policy?: ResolvedPolicySet): GuardVerdict {
  const normalized = command.replace(/\\\r?\n/g, '');
  const core = findCoreRule(normalized);
  if (core) return block(core);
  const packRules = policy?.blockedCommands.filter((rule) => rule.origin.scope !== 'core') ?? [];
  if (packRules.length === 0) return { action: 'allow' };
  const candidates = [...new Set(commandCandidates(normalized))];
  return evaluateRules(packRules, (rule) => candidates.some((candidate) => matchesBlockedCommand(rule, candidate)));
}

export function evaluateWritePath(filePath: string, policy?: ResolvedPolicySet, repoRoot?: string): GuardVerdict {
  return evaluateRules(policy?.protectedPaths, (rule) => matchesProtectedPath(rule, filePath, repoRoot));
}
