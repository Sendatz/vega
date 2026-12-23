import { execFileSync } from 'node:child_process';

export function npmInvocation(args, platform = process.platform, env = process.env) {
  if (/[\\/]npm-cli\.js$/.test(env.npm_execpath ?? '')) return [process.execPath, [env.npm_execpath, ...args]];
  return platform === 'win32' ? [env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', 'npm', ...args]] : ['npm', args];
}

export function execNpm(args, options) {
  return execFileSync(...npmInvocation(args), options);
}
