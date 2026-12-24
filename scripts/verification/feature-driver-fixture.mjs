import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { appendFileSync, statSync, watch } from 'node:fs';
import { appendFile, mkdir, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { promisify } from 'node:util';

const run = promisify(execFile);
const env = (name) => {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is required`);
  return value;
};
const base = () => `http://127.0.0.1:${env('SVEGA_PORT')}`;
const page = '<!doctype html><title>Fixture Checkout</title><h1 id="status">paid</h1>';

async function writeEvidence(name, body) {
  const dir = env('SVEGA_EVIDENCE_DIR');
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, name), body);
}

const observe = (value) => writeEvidence('observed.json', JSON.stringify(value));

const serviceFile = (name) => join(env('SVEGA_TMP_DIR'), `service.${name}`);

async function serviceReported(name) {
  const file = serviceFile(name);
  await appendFile(file, '');
  // macOS arms a file watch in the next poll phase and a directory watch at no observable point,
  // so watch the file and let one full poll phase pass before checking its size.
  await nextTurn();
  const watcher = watch(file);
  try {
    await nextTurn();
    while (statSync(file).size === 0) await once(watcher, 'change');
  } finally {
    watcher.close();
  }
}

const modes = {
  async serve() {
    const server = createServer((request, response) => {
      if (request.url === '/health') response.end('ok');
      else if (request.url === '/api/total') response.end(JSON.stringify({ total: 42, currency: 'USD' }));
      else if (request.url === '/shutdown') {
        response.setHeader('Connection', 'close');
        response.end('bye', () => {
          server.close();
          server.closeAllConnections();
        });
      } else response.end(page);
    });
    await mkdir(env('SVEGA_TMP_DIR'), { recursive: true });
    await writeFile(join(env('SVEGA_TMP_DIR'), 'service.pid'), String(process.pid));
    server.once('close', () => appendFileSync(serviceFile('closed'), String(process.pid)));
    server.listen(Number(env('SVEGA_PORT')), '127.0.0.1');
    await once(server, 'listening');
    await appendFile(serviceFile('ready'), 'ready');
  },
  async probe() {
    await serviceReported('ready');
    const response = await fetch(`${base()}/health`);
    await response.arrayBuffer();
    if (!response.ok) throw new Error(`health returned ${response.status}`);
  },
  async api() {
    const body = await (await fetch(`${base()}/api/total`)).text();
    await writeEvidence('api.json', body);
    await observe(JSON.parse(body));
  },
  async web() {
    const html = await (await fetch(`${base()}/`)).text();
    await writeEvidence('page.html', html);
    await observe({
      title: /<title>([^<]*)<\/title>/.exec(html)?.[1],
      status: /<h1 id="status">([^<]*)<\/h1>/.exec(html)?.[1],
    });
  },
  async cli() {
    const { stdout } = await run(process.execPath, ['-p', '6 * 7']);
    await writeFile(env('SVEGA_DB_PATH'), stdout);
    await writeEvidence('env.json', JSON.stringify({ db: env('SVEGA_DB_PATH'), port: env('SVEGA_PORT') }));
    await observe({ answer: stdout.trim() });
  },
  async teardown() {
    await fetch(`${base()}/shutdown`);
    await serviceReported('closed');
  },
};

const mode = modes[process.argv[2]];
if (!mode) throw new Error(`unknown mode ${process.argv[2]}`);
await mode();
