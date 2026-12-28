import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { connect, createServer } from 'node:net';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';

const scriptPath = fileURLToPath(import.meta.url);
const windows = process.platform === 'win32';
const systemRoot = process.env.SystemRoot ?? 'C:\\Windows';
const sampleModes = new Set(['report', 'held', 'silent', 'held-child', 'silent-child', 'sibling']);
const LIFETIME_MS = 60_000;
const DEADLINE_MS = 20_000;
const CLEANUP_MS = 10_000;
const oddArgs = ['', 'two words', 'quote"inside', 'C:\\work tree\\', '$HOME %PATH% *', 'a&b|c', 'é'];
const payloadKeys = ['SVEGA_BOUNDED_PAYLOAD', 'SVEGA_BOUNDED_PAYLOAD_HEAD', 'SVEGA_BOUNDED_PAYLOAD_TAIL'];

async function within(promise, ms, message) {
  let timer;
  const expired = new Promise((_, reject) => {
    timer = setTimeout(() => { reject(new Error(message)); }, ms);
  });
  try {
    await Promise.race([promise, expired]);
  } finally {
    clearTimeout(timer);
  }
}

function trackSamples() {
  const moments = new Map();
  const sockets = new Map();
  const connections = new Set();
  const moment = (key) => {
    if (!moments.has(key)) moments.set(key, { ...Promise.withResolvers(), done: false });
    return moments.get(key);
  };
  const record = (key) => {
    const entry = moment(key);
    entry.done = true;
    entry.resolve();
  };
  const server = createServer((socket) => {
    let text = '';
    connections.add(socket);
    socket.setEncoding('utf8');
    socket.on('error', () => undefined);
    socket.on('data', (chunk) => {
      const lines = (text + chunk).split('\n');
      text = lines.pop();
      for (const line of lines) {
        const [name, event] = line.split(' ');
        record(line);
        if (event !== 'started') continue;
        sockets.set(name, socket);
        socket.once('close', () => { record(`${name} closed`); });
        socket.write('go\n');
      }
    });
  });
  const close = async () => {
    const closed = new Promise((resolve) => { server.close(resolve); });
    for (const socket of connections) socket.destroy();
    await closed;
  };
  return { server, sockets, moment, close };
}

function observeJob(launch, jobs) {
  const startedAt = performance.now();
  const { child, retireScratch } = launch();
  const seen = { readyMs: null, stdoutBytes: 0, stderrBytes: 0, supervisorExit: null };
  jobs.push(() => ({ ...seen, requestBytesQueued: child.stdin?.bytesWritten ?? null }));
  child.stdout?.on('data', (chunk) => { seen.stdoutBytes += chunk.length; });
  child.stderr?.on('data', (chunk) => { seen.stderrBytes += chunk.length; });
  child.once('exit', (code, signal) => { seen.supervisorExit = signal ?? code; });
  return {
    child,
    retireScratch: () => {
      seen.readyMs ??= Math.round(performance.now() - startedAt);
      retireScratch();
    },
  };
}

function holdHost(holdInterrupts, windowsJob, jobs) {
  const system = holdInterrupts();
  if (windowsJob === undefined) return system;
  const held = holdInterrupts({
    ...system.host,
    spawn: (request) => windowsJob.spawnOwned(request, () => observeJob(windowsJob.startWindowsJob, jobs)),
    killTree: (child) => { child.kill('SIGKILL'); },
  });
  return {
    host: held.host,
    release: () => {
      held.release();
      system.release();
    },
  };
}

function outcome({ exitCode, stopped, failure }) {
  return JSON.stringify({ exitCode, stopped, failure });
}

export async function checkBoundedCommands(packageRoot, temp) {
  const load = (name) => import(pathToFileURL(join(packageRoot, 'dist', 'runners', name)).href);
  const { holdInterrupts, runBounded } = await load('bounded-command.js');
  const windowsJob = windows ? { ...await load('bounded-windows.js'), ...await load('windows-job.js') } : undefined;
  const jobs = [];
  const { server, sockets, moment, close } = trackSamples();
  const socketRoot = windows ? undefined : mkdtempSync('/tmp/svega-bc-');
  const { host, release } = holdHost(holdInterrupts, windowsJob, jobs);
  const address = socketRoot === undefined ? `\\\\.\\pipe\\svega-bounded-${randomUUID()}` : join(socketRoot, 's');
  const env = {
    ...(windows ? { SystemRoot: systemRoot, PATH: temp } : { PATH: '/usr/bin:/bin' }),
    SVEGA_BOUNDED_SOCKET: address,
    SVEGA_BOUNDED_NODE: process.execPath,
    SVEGA_BOUNDED_SCRIPT: scriptPath,
  };
  const runs = [];
  const start = (launch, timeoutMs = DEADLINE_MS) => {
    const run = runBounded({ cwd: temp, env, ...launch, timeoutMs, maxBuffer: 65_536 }, host);
    runs.push(run);
    return run;
  };
  const direct = (...args) => ({ command: process.execPath, args: [scriptPath, ...args] });
  const shellProgram = windows
    ? '"%SVEGA_BOUNDED_NODE%" "%SVEGA_BOUNDED_SCRIPT%"'
    : '"$SVEGA_BOUNDED_NODE" "$SVEGA_BOUNDED_SCRIPT"';
  const shellText = (...args) => `${shellProgram} ${args.join(' ')}`;
  const shell = (...args) => ({ command: shellText(...args) });

  const checkTransport = async (path, launch, payload) => {
    const result = await start({ ...launch, env: { ...env, ...payload } });
    const received = Object.entries(payload).map(([key, value]) => `${key}=${value}\n`).join('');
    const expected = { exitCode: 137, stdout: `["two words","a&b|c"]\n${received}`, stderr: 'payload warning\n' };
    assert.ok(isDeepStrictEqual(result, expected),
      `A ${path} command must receive quoted arguments and 12 KiB of environment data: ${outcome(result)}, `
      + `stdout length ${result.stdout.length} of ${expected.stdout.length}, stderr ${JSON.stringify(result.stderr.slice(0, 200))}`);
  };
  const checkTransports = async () => {
    const payload = Array.from({ length: 768 }, (_, index) => `bounded ${String(index).padStart(7, '0')} `).join('');
    const middle = payload.length / 2;
    await checkTransport('direct', direct('report', 'payload', 'two words', 'a&b|c'), { SVEGA_BOUNDED_PAYLOAD: payload });
    // cmd.exe ignores an inherited variable longer than 8191 characters.
    await checkTransport('shell', shell('report', 'payload', '"two words"', '"a&b|c"'), {
      SVEGA_BOUNDED_PAYLOAD_HEAD: payload.slice(0, middle),
      SVEGA_BOUNDED_PAYLOAD_TAIL: payload.slice(middle),
    });
  };
  const checkReports = async () => {
    const [odd, chained] = await Promise.all([
      start(direct('report', 'odd', ...oddArgs)),
      start({ command: `${shellText('report', 'first', 'one')} || ${shellText('report', 'second', 'two')}` }),
    ]);
    assert.deepEqual(odd, { exitCode: 137, stdout: `${JSON.stringify(oddArgs)}\n`, stderr: 'odd warning\n' },
      'A direct command must keep its arguments, both streams and exit code 137');
    assert.deepEqual(chained, { exitCode: 137, stdout: '["one"]\n["two"]\n', stderr: 'first warning\nsecond warning\n' },
      'A shell command must keep shell operators, both streams and exit code 137');
  };
  const checkEarlyLeader = async (mode, path, launch) => {
    const name = `${mode}-${path}`;
    const result = await start(launch(mode, name));
    const seen = JSON.stringify(result);
    assert.ok(moment(`${name} started`).done, `${name}: the child never started: ${seen}`);
    if (mode === 'held') {
      assert.ok(moment(`${name} orphaned`).done, `${name}: the leader did not exit before the deadline: ${seen}`);
      assert.equal(result.stopped, 'timeout', `${name}: held output must end in a timeout: ${seen}`);
      assert.equal(result.stdout, 'child ready\n', `${name}: output from the child must be kept`);
    } else {
      assert.deepEqual(result, { exitCode: 7, stdout: '', stderr: '' }, `${name}: the leader exit code must be kept`);
    }
    await within(moment(`${name} closed`).promise, CLEANUP_MS, `${name}: the child survived its bounded command`);
  };

  try {
    server.listen(address);
    await once(server, 'listening');
    await checkTransports();
    const sibling = start(direct('sibling', 'sibling'), LIFETIME_MS);
    const endedEarly = sibling.then((result) => {
      throw new Error(`The concurrent sibling ended before it was ready: ${outcome(result)}`);
    });
    await within(Promise.race([moment('sibling started').promise, endedEarly]), DEADLINE_MS,
      'The concurrent sibling never started');

    await Promise.all([
      checkReports(),
      checkEarlyLeader('held', 'direct', direct),
      checkEarlyLeader('held', 'shell', shell),
      checkEarlyLeader('silent', 'direct', direct),
      checkEarlyLeader('silent', 'shell', shell),
    ]);

    assert.ok(!moment('sibling closed').done, 'Cleanup of other commands must not end the concurrent sibling');
    const token = randomUUID();
    sockets.get('sibling').write(`finish ${token}\n`);
    assert.deepEqual(await sibling, { exitCode: 0, stdout: token, stderr: '' },
      'The concurrent sibling must still do new work after the other commands are reclaimed');
  } catch (error) {
    if (jobs.length === 0) throw error;
    const observed = JSON.stringify(jobs.map((observe) => observe()));
    throw new Error(`${error.message}\nWindows jobs in start order: ${observed}`, { cause: error });
  } finally {
    await close();
    await Promise.allSettled(runs);
    try {
      if (socketRoot !== undefined) rmSync(socketRoot, { recursive: true, force: true });
    } finally {
      release();
    }
  }
}

function runLeader(mode, name) {
  const output = mode === 'held' ? 'inherit' : 'ignore';
  // On Windows, libuv ends a non-detached child when its Node parent exits, which would hide a missing cleanup.
  const child = spawn(process.execPath, [scriptPath, `${mode}-child`, name], {
    detached: windows, windowsHide: true, stdio: ['ignore', output, output, 'ipc'],
  });
  child.once('message', () => { process.exit(7); });
}

function runConnected(mode, name) {
  const socket = connect(process.env.SVEGA_BOUNDED_SOCKET);
  socket.setEncoding('utf8');
  socket.on('error', () => undefined);
  socket.on('close', () => { process.exit(9); });
  socket.on('connect', () => { socket.write(`${name} started\n`); });
  if (mode === 'sibling') {
    let text = '';
    socket.on('data', (chunk) => {
      text += chunk;
      const token = /finish (\S+)\n/.exec(text)?.[1];
      if (token !== undefined) process.stdout.write(token, () => { process.exit(0); });
    });
    return;
  }
  process.once('disconnect', () => { socket.write(`${name} orphaned\n`); });
  socket.once('data', () => {
    if (mode === 'held-child') process.stdout.write('child ready\n');
    process.send('ready');
  });
}

function runSample([mode, name, ...args]) {
  setTimeout(() => { process.exit(9); }, LIFETIME_MS).unref();
  if (mode === 'report') {
    const received = payloadKeys.filter((key) => process.env[key] !== undefined)
      .map((key) => `${key}=${process.env[key]}\n`).join('');
    process.stdout.write(`${JSON.stringify(args)}\n${received}`);
    process.stderr.write(`${name} warning\n`);
    process.exitCode = 137;
  } else if (mode === 'held' || mode === 'silent') {
    runLeader(mode, name);
  } else {
    runConnected(mode, name);
  }
}

const [entry, ...sample] = process.argv.slice(1);
if (entry === scriptPath && process.env.SVEGA_BOUNDED_SOCKET && sampleModes.has(sample[0]) && sample[1]) runSample(sample);
