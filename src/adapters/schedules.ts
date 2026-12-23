import { homedir } from 'node:os';
import { basename, join, posix, resolve } from 'node:path';

const targets = ['github-actions', 'launchd', 'cron', 'systemd', 'docker'] as const;
const canonicalModes = ['full-check', 'fix-suggestions', 'suggest-tickets', 'suggest-by-impact'] as const;
const legacyModeMap: Readonly<Record<string, CanonicalScheduleMode>> = {
  'full-check': 'full-check',
  'fix-suggestions': 'fix-suggestions',
  'suggest-tickets': 'suggest-tickets',
  'suggest-by-impact': 'suggest-by-impact',
  'nightly-audit': 'full-check',
  'nightly-fix': 'fix-suggestions',
  'ticket-harvester': 'suggest-tickets',
  'impact-scout': 'suggest-by-impact',
};

const modeCommandArgv: Readonly<Record<CanonicalScheduleMode, readonly string[]>> = {
  'full-check': ['check', '--full'],
  'fix-suggestions': ['fix-suggestions'],
  'suggest-tickets': ['suggest-tasks', '--source', 'tickets'],
  'suggest-by-impact': ['suggest-tasks', '--source', 'impact'],
};

export type ScheduleTarget = typeof targets[number];
export type CanonicalScheduleMode = typeof canonicalModes[number];
export type ScheduleMode = CanonicalScheduleMode | 'nightly-audit' | 'nightly-fix' | 'ticket-harvester' | 'impact-scout';

export function isScheduleTarget(value: unknown): value is ScheduleTarget {
  return targets.some((target) => target === value);
}

export function isScheduleMode(value: unknown): value is ScheduleMode {
  return typeof value === 'string' && Object.hasOwn(legacyModeMap, value);
}

export function normalizeScheduleMode(mode: ScheduleMode): CanonicalScheduleMode {
  return legacyModeMap[mode] ?? 'full-check';
}

export interface GenerateScheduleOptions {
  readonly target: ScheduleTarget;
  readonly mode: ScheduleMode;
  readonly repoRoot: string;
  readonly slug?: string;
  readonly hour?: number;
  readonly minute?: number;
  readonly svegaBin?: string;
  readonly cacheRoot?: string;
  readonly homeDir?: string;
}

export interface ScheduleFile {
  readonly filename: string;
  readonly content: string;
}

export interface ScheduleArtifact extends ScheduleFile {
  readonly target: ScheduleTarget;
  readonly mode: CanonicalScheduleMode;
  readonly files: readonly ScheduleFile[];
}

const packageName = '@sendatz/vega';
const packageInstall = `npm install --global ${packageName}`;
const schedulerPath = '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin';

function clockField(value: number, maximum: number, name: string): number {
  if (!Number.isInteger(value) || value < 0 || value > maximum) throw new Error(`Invalid schedule ${name}: ${value}`);
  return value;
}

function singleLine(value: string, name: string): string {
  if (!value.trim() || /[\u0000-\u001f\u007f\ufffe\uffff]/.test(value)) throw new Error(`Invalid schedule ${name}`);
  return value;
}

function absolutePath(value: string): string {
  return /^\/(?!\/)/.test(value) ? posix.resolve(value) : resolve(value);
}

function shellArg(value: string): string {
  return /^[\w./-]+$/.test(value) ? value : "'" + value.replaceAll("'", "'\"'\"'") + "'";
}

function xml(value: string): string {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

function systemdArg(value: string): string {
  const escaped = value.replaceAll('%', '%%').replaceAll('$', '$$');
  return /^[\w./-]+$/.test(escaped) ? escaped : JSON.stringify(escaped);
}

function composeEscape(value: string): string {
  return value.replaceAll('$', () => '$$');
}

function composeLiteral(value: string): string {
  return JSON.stringify(composeEscape(value));
}

interface Schedule {
  readonly mode: CanonicalScheduleMode;
  readonly argv: readonly string[];
  readonly repo: string;
  readonly slug: string;
  readonly name: string;
  readonly hour: number;
  readonly minute: number;
  readonly cron: string;
  readonly bin: string;
  readonly cache: string;
  readonly customCache?: string;
}

function githubActions(schedule: Schedule): readonly [ScheduleFile] {
  const { name, cron, bin, mode, argv, customCache } = schedule;
  if (bin.includes('${{') || customCache?.includes('${{')) {
    throw new Error('GitHub Actions paths cannot contain workflow expressions');
  }
  const cache = customCache === undefined ? '"$HOME/.cache/svega"' : shellArg(customCache);
  const cmdLine = [shellArg(bin), ...argv.map(shellArg)].join(' ');
  return [{
    filename: `.github/workflows/${name}.yml`,
    content: `name: ${name}
on:
  schedule:
    - cron: "${cron}"
  workflow_dispatch:
permissions:
  contents: read
jobs:
  ${mode}:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v6
        with:
          fetch-depth: 0
          persist-credentials: false
      - uses: actions/setup-node@v6
        with:
          node-version: 22
      - run: ${packageInstall}
      - run: |
          export SVEGA_CACHE_DIR=${cache}
          ${cmdLine}
`,
  }];
}

function launchd(schedule: Schedule): readonly [ScheduleFile] {
  const { slug, hour, minute, repo, mode, argv, bin, cache } = schedule;
  const label = `com.sendatz.vega.${slug}.${mode}`;
  const args = ['/usr/bin/caffeinate', '-i', bin, ...argv].map((arg) => `    <string>${xml(arg)}</string>`).join('\n');
  return [{
    filename: `${label}.plist`,
    content: `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${label}</string>
  <key>ProgramArguments</key>
  <array>
${args}
  </array>
  <key>WorkingDirectory</key>
  <string>${xml(repo)}</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>${schedulerPath}</string>
    <key>SVEGA_CACHE_DIR</key>
    <string>${xml(cache)}</string>
  </dict>
  <key>StartCalendarInterval</key>
  <dict>
    <key>Hour</key>
    <integer>${hour}</integer>
    <key>Minute</key>
    <integer>${minute}</integer>
  </dict>
</dict>
</plist>
`,
  }];
}

function cronFile(schedule: Schedule): readonly [ScheduleFile] {
  const { name, repo, bin, argv, cron, customCache } = schedule;
  const cache = customCache === undefined ? '"$HOME/.cache/svega"' : shellArg(customCache);
  const cmdLine = [shellArg(bin), ...argv.map(shellArg)].join(' ');
  const command = `cd ${shellArg(repo)} && SVEGA_CACHE_DIR=${cache} ${cmdLine}`;
  return [{
    filename: `${name}.cron`,
    content: `PATH=${schedulerPath}\n${cron} ${command.replaceAll('%', '\\%')}\n`,
  }];
}

function systemd(schedule: Schedule): readonly [ScheduleFile, ScheduleFile] {
  const { name, hour, minute, repo, mode, argv, bin, customCache } = schedule;
  const time = [hour, minute].map((value) => String(value).padStart(2, '0')).join(':');
  const environment = customCache === undefined
    ? 'SVEGA_CACHE_DIR=%h/.cache/svega'
    : JSON.stringify(`SVEGA_CACHE_DIR=${customCache.replaceAll('%', '%%')}`);
  const execStart = [systemdArg(bin), ...argv.map(systemdArg)].join(' ');
  return [{
    filename: `${name}.timer`,
    content: `[Unit]
Description=Vega ${mode} schedule

[Timer]
OnCalendar=*-*-* ${time}:00
Persistent=true

[Install]
WantedBy=timers.target
`,
  }, {
    filename: `${name}.service`,
    content: `[Unit]
Description=Vega ${mode}

[Service]
Type=oneshot
WorkingDirectory=${repo.replaceAll('%', '%%')}
Environment=${environment}
ExecStart=${execStart}
`,
  }];
}

function docker(schedule: Schedule): readonly [ScheduleFile] {
  const { name, repo, argv, bin, cron, customCache } = schedule;
  const cmdLine = [shellArg(bin), ...argv.map(shellArg)].join(' ');
  const job = `${cron} cd /repo && SVEGA_CACHE_DIR=/var/cache/svega ${cmdLine}`;
  return [{
    filename: `${name}.compose.yml`,
    content: `services:
  ${name}:
    image: node:22-alpine
    working_dir: /repo
    volumes:
      - type: bind
        source: ${composeLiteral(repo)}
        target: /repo
      - type: bind
        source: ${customCache === undefined ? '"${HOME}/.cache/svega"' : composeLiteral(customCache)}
        target: /var/cache/svega
    command:
      - sh
      - -ec
      - |
        apk add --no-cache git
        ${packageInstall}
        git config --global --add safe.directory /repo
        printf '%s\\n' ${composeEscape(shellArg(job))} > /etc/crontabs/root
        exec crond -f -l 8 -L /dev/stdout
`,
  }];
}

const renderers = { 'github-actions': githubActions, launchd, cron: cronFile, systemd, docker };

export function generateScheduleArtifact(options: GenerateScheduleOptions): ScheduleArtifact {
  const { target } = options;
  if (!isScheduleTarget(target)) throw new Error(`Unsupported schedule target: ${target}`);
  if (!isScheduleMode(options.mode)) throw new Error(`Unsupported schedule mode: ${options.mode}`);
  const mode = normalizeScheduleMode(options.mode);
  const argv = modeCommandArgv[mode];
  const repo = absolutePath(singleLine(options.repoRoot, 'repository path'));
  const slug = (options.slug ?? basename(repo)).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'project';
  const hour = clockField(options.hour ?? 2, 23, 'hour');
  const minute = clockField(options.minute ?? 0, 59, 'minute');
  const customCache = options.cacheRoot === undefined ? undefined : absolutePath(singleLine(options.cacheRoot, 'cache path'));
  const cache = customCache ?? join(options.homeDir ?? homedir(), '.cache', 'svega');
  const files = renderers[target]({
    mode, argv, repo, slug, name: `svega-${slug}-${mode}`, hour, minute,
    cron: `${minute} ${hour} * * *`, bin: singleLine(options.svegaBin ?? 'svega', 'executable'),
    cache, ...(customCache === undefined ? {} : { customCache }),
  });
  const [primary] = files;
  return { target, mode, ...primary, files };
}
