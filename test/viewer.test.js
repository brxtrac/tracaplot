import test from 'node:test';
import assert from 'node:assert/strict';
import { createMemoryViewerServer } from '../viewer/server.js';

async function listen(server) {
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return `http://127.0.0.1:${server.address().port}`;
}

async function close(server) {
  await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
}

test('memory viewer exposes allowlisted DKG fields with bounded paging', async () => {
  const calls = [];
  const server = createMemoryViewerServer({
    config: { contextGraph: 'tracaplot', communityId: 'community-1' },
    dkg: {
      async queryRecentArtefacts(options) {
        calls.push(options);
        return [{
          eventId: 'event-1234567890',
          kind: 'qa',
          title: 'What is community memory?',
          summary: 'Grounded knowledge reused by people and agents.',
          provenance: 'user_teach',
          created: '2026-07-14T12:00:00.000Z',
          confidence: '90',
          topics: ['dkg'],
          actorIdentity: 'must-not-leak',
          secret: 'must-not-leak'
        }];
      }
    }
  });
  const origin = await listen(server);

  try {
    const response = await fetch(`${origin}/api/memory?page=999&kind=qa`);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.match(response.headers.get('content-security-policy'), /default-src 'self'/);
    const body = await response.json();
    assert.deepEqual(calls, [{ limit: 21, offset: 2000, kind: 'qa', communityId: 'community-1' }]);
    assert.equal(body.contextGraph, 'tracaplot');
    assert.equal(body.page, 100);
    assert.equal(body.items[0].title, 'What is community memory?');
    assert.equal(body.items[0].provenance, 'user_teach');
    assert.equal('secret' in body.items[0], false);
    assert.equal('actorIdentity' in body.items[0], false);
  } finally {
    await close(server);
  }
});

test('memory viewer serves static UI and rejects writes', async () => {
  const server = createMemoryViewerServer({
    config: { contextGraph: 'tracaplot', communityId: '' },
    dkg: { async queryRecentArtefacts() { return []; } }
  });
  const origin = await listen(server);

  try {
    const page = await fetch(origin);
    assert.equal(page.status, 200);
    assert.match(page.headers.get('content-type'), /text\/html/);
    assert.match(await page.text(), /TRACaPlot Memory Trail/);

    const write = await fetch(`${origin}/api/memory`, { method: 'POST' });
    assert.equal(write.status, 405);
    assert.equal(write.headers.get('allow'), 'GET');
    assert.deepEqual(await write.json(), { error: 'method_not_allowed' });
  } finally {
    await close(server);
  }
});
