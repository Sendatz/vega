import assert from 'node:assert/strict';
import test from 'node:test';
import { daemonRequest } from './foreground-start.js';

const serve = '"node" "service.js" serve';

const rejected: readonly (readonly [string, string])[] = [
  ['true --detach', '--detach'],
  ['true --daemonize', '--daemonize'],
  ['true --daemonize yes', '--daemonize'],
  ['true --detach=true', '--detach=true'],
  ['true "--detach"', '--detach'],
  ['setsid true', 'setsid'],
  ['nohup true &', 'nohup'],
  ['FOO=1 exec /usr/bin/nohup true', '/usr/bin/nohup'],
  ['env A=b setsid -f true', 'setsid'],
  ['true --daemonize \\\n  yes', '--daemonize'],
  ['true --daemonize \\\n  ""', '--daemonize'],
  ['true --daemonize \\\n', '--daemonize'],
  ['true \\\n  --detach', '--detach'],
  ['true --daemonize\nno', '--daemonize'],
  ['true --daemonize; no', '--daemonize'],
  ['true --daemonize \\\\\n  no', '--daemonize'],
  ['true # \\\nsetsid true', 'setsid'],
  ['se\\\ntsid true', 'setsid'],
  ['2>"$SVEGA_TMP_DIR/start log" nohup true', 'nohup'],
  ['>>log <in setsid true', 'setsid'],
  ['12> \\\n log nohup true', 'nohup'],
  ['2>&1 >|log <>rw nohup true', 'nohup'],
  ['true --daemonize >log', '--daemonize'],
  ['true --daemonize 0>log', '--daemonize'],
  ['true --daemonize <&0 yes', '--daemonize'],
  ['true --daemonize=yes>log', '--daemonize=yes'],
  ['true --daemonize 2\\\n>log', '--daemonize'],
  ['true --daemonize 2\\\n\\\n>log', '--daemonize'],
  ['command setsid true', 'setsid'],
  ['touch "launched"; true --detach', '--detach'],
];

const allowed: readonly string[] = [
  `${serve} --daemonize no`,
  `${serve} --detach=false`,
  `echo "pass --detach to setsid or nohup"; ${serve}`,
  `echo nohup setsid; ${serve} # never --daemonize`,
  `${serve} --daemonize \\\n  no`,
  `${serve} --daemon\\\nize=\\\nno`,
  `${serve} "--daemonize" "n\\\no"`,
  `${serve} --daemonize 2>"$SVEGA_TMP_DIR/start.log" no`,
  `${serve} --daemonize 2\\\n>"$SVEGA_TMP_DIR/start.log" no`,
  `${serve} --daemonize 2\\\n\\\n>"$SVEGA_TMP_DIR/start.log" no`,
  `${serve} --daemonize >&2 \\\n  no`,
  `${serve} --daemonize=0>"$SVEGA_TMP_DIR/start.log"`,
  `>"$SVEGA_TMP_DIR/nohup" ${serve} >&2`,
  `echo a2>"$SVEGA_TMP_DIR/nohup" '>' nohup \\> setsid; ${serve}`,
  `${serve} --detach=off`,
  `${serve} --detach=0`,
  `${serve} --detach=NO`,
  `${serve} --daemonize False`,
  'exit 0',
  '',
  '   ',
  ' \t\n ',
];

test('a command that asks for a background service returns the offending word', () => {
  for (const [command, reason] of rejected) {
    assert.equal(daemonRequest(command), reason, JSON.stringify(command));
  }
});

test('foreground, disabled, quoted and empty commands return undefined', () => {
  for (const command of allowed) {
    assert.equal(daemonRequest(command), undefined, JSON.stringify(command));
  }
});
