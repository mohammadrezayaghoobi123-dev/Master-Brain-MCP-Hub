import { afterEach, describe, expect, it } from 'vitest';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { BrainClient } from '../src/brain/client.js';

async function listen(server: Server): Promise<number> {
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return (server.address() as AddressInfo).port;
}

async function close(server: Server): Promise<void> {
  if (!server.listening) return;
  await new Promise<void>((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
  });
}

describe('BrainClient real-socket redirect policy', () => {
  const servers: Server[] = [];

  afterEach(async () => {
    await Promise.all(servers.splice(0).map(close));
  });

  it('does not forward a POST body after the first hop returns a 307 redirect', async () => {
    let firstHopRequests = 0;
    let redirectedRequests = 0;

    const target = createServer((request, response) => {
      redirectedRequests += 1;
      request.resume();
      response.writeHead(201, { 'content-type': 'application/json' });
      response.end(JSON.stringify({
        id: '123e4567-e89b-42d3-a456-426614174000',
        type: 'decision',
        content: 'must not be duplicated',
        tags: ['security'],
        timestamp: '2026-12-02T00:00:00.000Z',
        source: { tool: 'manual' },
      }));
    });
    const targetPort = await listen(target);
    servers.push(target);

    const firstHop = createServer((request, response) => {
      firstHopRequests += 1;
      request.resume();
      request.on('end', () => {
        response.writeHead(307, {
          location: `http://127.0.0.1:${targetPort}/redirected-write`,
        });
        response.end();
      });
    });
    const firstPort = await listen(firstHop);
    servers.push(firstHop);

    const client = new BrainClient({ baseUrl: `http://127.0.0.1:${firstPort}` });

    await expect(client.save({
      type: 'decision',
      content: 'must not be duplicated',
      tags: ['security'],
      source: { tool: 'manual' },
    })).rejects.toMatchObject({ code: 'BRAIN_UNREACHABLE' });

    expect(firstHopRequests).toBe(1);
    expect(redirectedRequests).toBe(0);
  });

  it('continues to follow redirects for read-only GET requests', async () => {
    let redirectedReads = 0;
    const target = createServer((request, response) => {
      redirectedReads += 1;
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({
        totalEntries: 0,
        entriesByType: {},
        entriesBySource: {},
        lastUpdated: null,
        storageSize: '0 B',
      }));
    });
    const targetPort = await listen(target);
    servers.push(target);

    const firstHop = createServer((_request, response) => {
      response.writeHead(302, {
        location: `http://127.0.0.1:${targetPort}/redirected-read`,
      });
      response.end();
    });
    const firstPort = await listen(firstHop);
    servers.push(firstHop);

    const client = new BrainClient({ baseUrl: `http://127.0.0.1:${firstPort}` });
    await expect(client.stats()).resolves.toMatchObject({ totalEntries: 0 });
    expect(redirectedReads).toBe(1);
  });

  it('does not forward the configured Backend service credential across a cross-origin GET redirect', async () => {
    let firstHopAuthorization: string | undefined;
    let redirectedAuthorization: string | undefined;

    const target = createServer((request, response) => {
      redirectedAuthorization = request.headers.authorization;
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({
        totalEntries: 0,
        entriesByType: {},
        entriesBySource: {},
        lastUpdated: null,
        storageSize: '0 B',
      }));
    });
    const targetPort = await listen(target);
    servers.push(target);

    const firstHop = createServer((request, response) => {
      firstHopAuthorization = request.headers.authorization;
      response.writeHead(302, {
        location: `http://127.0.0.1:${targetPort}/cross-origin-read`,
      });
      response.end();
    });
    const firstPort = await listen(firstHop);
    servers.push(firstHop);

    const client = new BrainClient({
      baseUrl: `http://127.0.0.1:${firstPort}`,
      apiKey: 'backend-service-credential-must-not-leak',
    });

    await expect(client.stats()).resolves.toMatchObject({ totalEntries: 0 });
    expect(firstHopAuthorization).toBe('Bearer backend-service-credential-must-not-leak');
    expect(redirectedAuthorization).toBeUndefined();
  });

});
