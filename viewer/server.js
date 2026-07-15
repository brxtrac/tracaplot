#!/usr/bin/env node
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { DkgClient } from '../src/dkg-client.js';
import { loadConfig } from '../src/config.js';

const ASSETS = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/styles.css', ['styles.css', 'text/css; charset=utf-8']],
  ['/app.js', ['app.js', 'text/javascript; charset=utf-8']]
]);
const KINDS = new Set(['qa', 'announcement', 'decision', 'timeline', 'note']);
function setHeaders(response) {
  response.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'");
  response.setHeader('Referrer-Policy', 'no-referrer');
  response.setHeader('X-Content-Type-Options', 'nosniff');
  response.setHeader('X-Frame-Options', 'DENY');
}

function publicMemory(item = {}) {
  return {
    eventId: String(item.eventId || ''),
    kind: KINDS.has(item.kind) ? item.kind : 'memory',
    title: String(item.title || '').slice(0, 500),
    summary: String(item.summary || item.answer || '').slice(0, 1000),
    provenance: String(item.provenance || 'published artefact').slice(0, 80),
    created: Number.isFinite(Date.parse(item.created || '')) ? new Date(item.created).toISOString() : '',
    confidence: String(item.confidence || '').slice(0, 20),
    topics: Array.isArray(item.topics) ? item.topics.slice(0, 12).map((topic) => String(topic).slice(0, 80)) : []
  };
}

export function createMemoryViewerServer({ config, dkg }) {
  return createServer(async (request, response) => {
    setHeaders(response);
    if (request.method !== 'GET') {
      response.writeHead(405, { Allow: 'GET', 'Content-Type': 'application/json; charset=utf-8' });
      response.end(JSON.stringify({ error: 'method_not_allowed' }));
      return;
    }

    const url = new URL(request.url || '/', 'http://localhost');
    if (url.pathname === '/api/memory') {
      const page = Math.max(0, Math.min(100, Number.parseInt(url.searchParams.get('page') || '0', 10) || 0));
      const requestedKind = url.searchParams.get('kind') || '';
      const kind = KINDS.has(requestedKind) ? requestedKind : '';
      try {
        const items = await dkg.queryRecentArtefacts({
          limit: 21,
          offset: page * 20,
          kind,
          communityId: config.communityId || ''
        });
        response.writeHead(200, {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'no-store'
        });
        response.end(JSON.stringify({
          contextGraph: config.contextGraph,
          page,
          kind,
          hasNext: items.length > 20,
          items: items.slice(0, 20).map(publicMemory)
        }));
      } catch (error) {
        console.error(`Viewer DKG query failed: ${error instanceof Error ? error.message : String(error)}`);
        response.writeHead(503, {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'no-store',
          'Retry-After': '5'
        });
        response.end(JSON.stringify({ error: 'memory_unavailable' }));
      }
      return;
    }

    const asset = ASSETS.get(url.pathname);
    if (!asset) {
      response.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
      response.end('Not found');
      return;
    }
    try {
      const body = await readFile(new URL(asset[0], import.meta.url));
      response.writeHead(200, { 'Content-Type': asset[1], 'Cache-Control': 'no-cache' });
      response.end(body);
    } catch {
      response.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
      response.end('Viewer asset unavailable');
    }
  });
}

export async function startMemoryViewer(env = process.env) {
  const config = loadConfig(env);
  const dkg = new DkgClient(config);
  const server = createMemoryViewerServer({ config, dkg });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(config.viewerPort, config.viewerHost, resolve);
  });
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : config.viewerPort;
  console.log(`TRACaPlot memory viewer: http://${config.viewerHost}:${port}`);
  console.log(`Read-only DKG graph: ${config.contextGraph}`);
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  startMemoryViewer().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
