import dgram from 'node:dgram';
import { readFile, writeFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';

const resolverPath = '/etc/resolv.conf';
if (typeof process.getuid !== 'function' || process.getuid() !== 0) {
  throw new Error('This isolated DNS integration test must run as root inside its disposable CI runner.');
}

const originalResolver = await readFile(resolverPath, 'utf8');
const server = dgram.createSocket('udp4');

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
  const response = Buffer.from(query);
  const queryFlags = query.readUInt16BE(2);
  response.writeUInt16BE((queryFlags & 0x7900) | 0x8082, 2); // QR + RA + SERVFAIL
  response.writeUInt16BE(0, 6);  // ANCOUNT
  response.writeUInt16BE(0, 8);  // NSCOUNT
  response.writeUInt16BE(0, 10); // ARCOUNT
  server.send(response, remote.port, remote.address);
});

await listen();

try {
  await writeFile(resolverPath, 'nameserver 127.0.0.1\\noptions timeout:1 attempts:1 ndots:1\\n', 'utf8');

  const clientModule = resolve('dist/brain/client.js').replaceAll('\\\\', '/');
  const childSource = `
    import { BrainClient } from ${JSON.stringify(new URL('file://' + clientModule).href)};
    const client = new BrainClient({ baseUrl: 'http://eai-again.integration.invalid:8123', timeoutMs: 5000 });
    try {
      await client.stats();
      console.error('Expected the controlled SERVFAIL resolver to reject the request.');
      process.exit(2);
    } catch (error) {
      const actual = {
        code: error?.code,
        networkCode: error?.details?.networkCode,
        requestDisposition: error?.details?.requestDisposition,
      };
      if (
        actual.code !== 'BRAIN_UNREACHABLE' ||
        actual.networkCode !== 'EAI_AGAIN' ||
        actual.requestDisposition !== 'not_dispatched'
      ) {
        console.error('Unexpected BrainClient classification:', JSON.stringify(actual));
        process.exit(3);
      }
      console.log('Real Fetch/Undici DNS SERVFAIL classified as EAI_AGAIN / not_dispatched.');
    }
  `;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', childSource], {
    cwd: process.cwd(),
    encoding: 'utf8',
    timeout: 10000,
  });
  if (child.stdout) process.stdout.write(child.stdout);
  if (child.stderr) process.stderr.write(child.stderr);
  if (child.error) throw child.error;
  if (child.status !== 0) throw new Error(`DNS integration child exited with status ${child.status}`);
} finally {
  await writeFile(resolverPath, originalResolver, 'utf8');
  await new Promise((resolveClose, rejectClose) => {
    server.close((error) => error ? rejectClose(error) : resolveClose());
  });
}
