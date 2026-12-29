import dgram from 'node:dgram';
import { readFile, writeFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const resolverPath = '/etc/resolv.conf';
if (typeof process.getuid !== 'function' || process.getuid() !== 0) {
  throw new Error('This isolated DNS integration test must run as root inside its disposable CI runner.');
}

const originalResolver = await readFile(resolverPath, 'utf8');
const server = dgram.createSocket('udp4');
let answeredQueries = 0;

function listen() {
  return new Promise((resolveListen, reject) => {
    server.once('error', reject);
    server.bind(53, '127.0.0.1', () => {
      server.removeListener('error', reject);
      resolveListen();
    });
  });
}

server.on('message', (query, remote) => {
  if (query.length < 12) return;
  answeredQueries += 1;
  const response = Buffer.from(query);
  const queryFlags = query.readUInt16BE(2);
  response.writeUInt16BE((queryFlags & 0x7900) | 0x8082, 2); // QR + RA + SERVFAIL
  response.writeUInt16BE(0, 6);
  response.writeUInt16BE(0, 8);
  response.writeUInt16BE(0, 10);
  server.send(response, remote.port, remote.address);
});

await listen();

try {
  await writeFile(resolverPath, 'nameserver 127.0.0.1\noptions timeout:1 attempts:1 ndots:1\n', 'utf8');

  const clientModule = resolve('dist/brain/client.js');
  const childSource = [
    'import { BrainClient } from ' + JSON.stringify(pathToFileURL(clientModule).href) + ';',
    "const client = new BrainClient({ baseUrl: 'http://eai-again.integration.invalid:8123', timeoutMs: 5000 });",
    'try {',
    '  await client.stats();',
    "  console.error('Expected the controlled SERVFAIL resolver to reject the request.');",
    '  process.exit(2);',
    '} catch (error) {',
    '  const actual = { code: error?.code, networkCode: error?.details?.networkCode, requestDisposition: error?.details?.requestDisposition };',
    "  if (actual.code !== 'BRAIN_UNREACHABLE' || actual.networkCode !== 'EAI_AGAIN' || actual.requestDisposition !== 'not_dispatched') {",
    "    console.error('Unexpected BrainClient classification:', JSON.stringify(actual));",
    '    process.exit(3);',
    '  }',
    "  console.log('Real Fetch/Undici DNS SERVFAIL classified as EAI_AGAIN / not_dispatched.');",
    '}',
  ].join('\n');

  const child = await new Promise((resolveChild, rejectChild) => {
    const proc = spawn(process.execPath, ['--input-type=module', '-e', childSource], {
      cwd: process.cwd(),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let settled = false;
    const timer = setTimeout(() => {
      proc.kill('SIGKILL');
      if (!settled) {
        settled = true;
        rejectChild(new Error('DNS integration child timed out after 10 seconds.'));
      }
    }, 10000);
    proc.stdout.on('data', (chunk) => { stdout += chunk; });
    proc.stderr.on('data', (chunk) => { stderr += chunk; });
    proc.once('error', (error) => {
      clearTimeout(timer);
      if (!settled) {
        settled = true;
        rejectChild(error);
      }
    });
    proc.once('close', (status) => {
      clearTimeout(timer);
      if (!settled) {
        settled = true;
        resolveChild({ status, stdout, stderr });
      }
    });
  });
  if (child.stdout) process.stdout.write(child.stdout);
  if (child.stderr) process.stderr.write(child.stderr);
  if (child.status !== 0) throw new Error('DNS integration child exited with status ' + child.status);
  if (answeredQueries === 0) {
    throw new Error('Controlled DNS resolver received no query; SERVFAIL path was not exercised.');
  }
  console.log('Controlled DNS resolver answered ' + answeredQueries + ' SERVFAIL query/queries.');
} finally {
  await writeFile(resolverPath, originalResolver, 'utf8');
  await new Promise((resolveClose, rejectClose) => {
    server.close((error) => error ? rejectClose(error) : resolveClose());
  });
}
