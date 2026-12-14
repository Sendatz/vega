const SHELL_TOKEN = /((?:\\\n)+|#.*)|((?:\d(?:\d|\\\n)*)?(?:<[&>]?|>[>&|]?))|([;&|()\n]+)|((?:'[^']*'|"(?:\\[\s\S]|[^"\\])*"|\\[\s\S]|[^\s;&|()<>'"\\])+)/g;
const COMMAND_PREFIX = /^(?:exec|env|command|[A-Za-z_]\w*=.*)$/;
const DAEMON_LAUNCHER = /^(?:.*\/)?(?:setsid|nohup)$/;
const DAEMON_FLAG = /^--(?:detach|daemonize)(?:=(.*))?$/;
const DAEMON_OFF = /^(?:no|false|off|0)$/i;

export function daemonRequest(command: string): string | undefined {
  const words: { readonly text: string; readonly leads: boolean }[] = [];
  let leads = true;
  let redirected = false;
  for (const [, skipped, redirect, separator, raw] of command.matchAll(SHELL_TOKEN)) {
    if (skipped !== undefined) continue;
    const isTarget = redirected;
    redirected = redirect !== undefined;
    if (separator !== undefined) leads = true;
    if (raw === undefined || isTarget) continue;
    const text = raw.replace(/\\\n|["'\\]/g, '');
    words.push({ text, leads });
    leads &&= COMMAND_PREFIX.test(text);
  }
  return words.find(({ text, leads: isCommand }, index) => {
    if (isCommand && DAEMON_LAUNCHER.test(text)) return true;
    const flag = DAEMON_FLAG.exec(text);
    const next = words[index + 1];
    return flag !== null && !DAEMON_OFF.test(flag[1] ?? (next?.leads === false ? next.text : ''));
  })?.text;
}
