import test from 'node:test';
import assert from 'node:assert/strict';
import { DkgClient, artefactTriples, NS } from '../src/dkg-client.js';
import { buildArtefactEvent } from '../src/artefacts.js';

const TEST_KEY = 'test-pseudonym-key-at-least-32-bytes-long!!';

function makeAdapterClient() {
  const calls = [];
  return {
    calls,
    async createContextGraph(id, name, description) {
      calls.push(['createContextGraph', id, name, description]);
      return { created: id };
    },
    async createKnowledgeAsset(contextGraphId, name, opts) {
      calls.push(['createKnowledgeAsset', contextGraphId, name, opts]);
      return {
        assertionUri: `did:dkg:context-graph:${contextGraphId}/_wm/${name}`,
        shareOperationId: 'swm-test',
        graph: `did:dkg:context-graph:${contextGraphId}/_shared_memory`,
        triplesWritten: opts.quads.length
      };
    },
    async share(contextGraphId, quads) {
      calls.push(['share', contextGraphId, quads.length]);
      return {
        shareOperationId: 'swm-share',
        graph: `did:dkg:context-graph:${contextGraphId}/_shared_memory`,
        triplesWritten: quads.length
      };
    },
    async query(sparql) {
      calls.push(['query', sparql]);
      return {
        result: {
          bindings: [
            {
              s: { value: `${NS}artefact/abc` },
              eventId: { value: 'abc' },
              kind: { value: 'qa' },
              title: { value: 'Q&A: DKG' },
              summary: { value: 'Context Graphs store shared memory' },
              question: { value: 'Where is shared memory stored?' },
              answer: { value: 'Context Graphs store shared memory.' },
              confidence: { value: '80' },
              created: { value: '2026-07-14T00:00:00.000Z' },
              topic: { value: 'dkg' },
              provenance: { value: 'telegram_observation' },
              sourceExcerpt: { value: 'Question and answer observed in Telegram.' },
              evidenceText: { value: 'Context Graphs store shared memory' }
            }
          ]
        }
      };
    }
  };
}

test('artefactTriples include ConversationArtefact type and kind', () => {
  const event = buildArtefactEvent({
    id: 'test-id-1',
    kind: 'decision',
    summary: 'We decided to use DKG v10 Shared Working Memory first.',
    chat: { id: '-100', title: 'OT' },
    user: { id: '7', username: 'lead' }
  });
  const triples = artefactTriples(event, TEST_KEY);
  assert.ok(triples.some((t) => t.predicate === 'rdf:type' && t.object === `${NS}ConversationArtefact`));
  assert.ok(triples.some((t) => t.predicate === `${NS}artefactKind` && t.object.includes('decision')));
  assert.ok(triples.some((t) => t.predicate === `${NS}communityToken`));
  assert.ok(triples.some((t) => t.predicate === 'http://purl.org/dc/terms/created' && t.object.includes('XMLSchema#dateTime')));
  // raw telegram user id should not appear as a plain literal predicate
  assert.equal(triples.some((t) => t.predicate === `${NS}telegramUserId`), false);
});

test('artefactTriples fail closed across shared objects and omit raw Telegram IDs', () => {
  const privateText = '@alice https://secret.example/path 0x1234567890123456789012345678901234567890 alice@example.com +1 (415) 555-2671';
  const event = buildArtefactEvent({
    id: 'private-text',
    kind: 'qa',
    title: `Title ${privateText}`,
    summary: `Summary ${privateText}`,
    question: `Question ${privateText}?`,
    answer: `Answer ${privateText}`,
    text: `Excerpt ${privateText}`,
    topics: [`topic ${privateText}`],
    chat: { id: '-100987654321', title: 'Private group' },
    user: { id: '99887766', username: 'alice' },
    messageIds: ['55443322'],
    redact: false
  });
  // Simulate an older/local caller retaining raw payload before publication.
  event.payload.summary = `Raw summary ${privateText}`;
  event.payload.answer = `Raw answer ${privateText}`;
  const triples = artefactTriples(event, TEST_KEY);
  for (const triple of triples) {
    assert.doesNotMatch(triple.object, /@alice|secret\.example|0x1234567890123456789012345678901234567890|alice@example\.com|\+1 \(415\) 555-2671|"-100987654321"|"99887766"|"55443322"/);
  }
  const objects = triples.map((triple) => triple.object).join('\n');
  assert.match(objects, /@\[user\]|\[url\]|0x\[wallet\]|\[email\]|\[phone\]/);
  assert.equal(triples.some((triple) => triple.predicate === `${NS}sourceMessageId`), false);
});

test('writeArtefact publishes via createKnowledgeAsset when available', async () => {
  const adapter = makeAdapterClient();
  const client = new DkgClient({
    contextGraph: 'tracaplot',
    dkgWrites: true,
    dkgPseudonymKey: TEST_KEY,
    dkgNodeUrl: 'http://127.0.0.1:9200',
    publishToSharedMemory: true
  }, { adapterClient: adapter });

  const event = buildArtefactEvent({
    id: 'publish-1',
    kind: 'announcement',
    summary: 'Announcement: TRACaPlot memory graph is live on DKG v10.',
    chat: { id: '-200', title: 'OriginTrail' },
    user: { id: '9', username: 'admin' },
    testMode: true
  });

  const result = await client.writeArtefact(event);
  assert.equal(result.mode, 'openclaw-dkg-adapter');
  assert.match(result.graph, /tracaplot/);
  assert.ok(adapter.calls.some((call) => call[0] === 'createContextGraph'));
  assert.ok(adapter.calls.some((call) => call[0] === 'createKnowledgeAsset'));
});

test('queryByText scores local-filtered DKG bindings', async () => {
  const adapter = makeAdapterClient();
  const client = new DkgClient({
    contextGraph: 'tracaplot',
    dkgReads: true,
    dkgPseudonymKey: TEST_KEY,
    dkgQueryTimeoutMs: 2000
  }, { adapterClient: adapter });
  const hits = await client.queryByText('context graph shared memory', { limit: 3, communityId: '-9001' });
  assert.equal(hits.length, 1);
  assert.equal(hits[0].kind, 'qa');
  assert.equal(hits[0].provenance, 'telegram_observation');
  assert.deepEqual(hits[0].evidence, ['Context Graphs store shared memory']);
  const sparql = adapter.calls.find((call) => call[0] === 'query')[1];
  assert.match(sparql, /sourceExcerpt/);
  assert.match(sparql, /evidenceText/);
  assert.match(sparql, /FILTER\(CONTAINS/);
  assert.match(sparql, /communityToken/);
  assert.match(sparql, /FILTER\(STR\(\?g\) = "did:dkg:context-graph:tracaplot" \|\| STRSTARTS\(STR\(\?g\), "did:dkg:context-graph:tracaplot\/"\)\)/);
  assert.doesNotMatch(sparql, /FILTER\(CONTAINS\(STR\(\?g\), "did:dkg:context-graph:tracaplot"\)\)/);
});

test('queryRecentArtefacts applies kind and local page offset after dedupe', async () => {
  const adapter = makeAdapterClient();
  const client = new DkgClient({
    contextGraph: 'tracaplot',
    dkgReads: true,
    dkgQueryTimeoutMs: 2000
  }, { adapterClient: adapter });
  const items = await client.queryRecentArtefacts({
    limit: 1,
    offset: 1,
    kind: 'qa',
    since: '2026-07-13T00:00:00.000Z'
  });
  assert.equal(items.length, 1);
  const sparql = adapter.calls.find((call) => call[0] === 'query')[1];
  assert.match(sparql, /http:\/\/purl\.org\/dc\/terms\/created/);
  assert.match(sparql, /<dcterms:created>/);
  assert.match(sparql, /COALESCE\(\?createdFull, \?createdCompact\)/);
  assert.match(sparql, /FILTER\(LCASE\(STR\(\?kind\)\)/);
  assert.match(sparql, /FILTER\(BOUND\(\?createdValue\) && STR\(\?createdValue\) > "2026-07-13T00:00:00.000Z"\)/);
  assert.match(sparql, /GROUP BY \?s/);
  assert.match(sparql, /ORDER BY DESC\(\?created\)/);
  assert.match(sparql, /LIMIT 1/);
  assert.match(sparql, /OFFSET 1/);
});

test('queryRecentArtefacts returns mixed compact and full created values in descending order', async () => {
  const calls = [];
  const adapter = {
    async query(sparql) {
      calls.push(sparql);
      assert.match(sparql, /createdFull/);
      assert.match(sparql, /createdCompact/);
      return {
        result: {
          bindings: [
            { s: { value: `${NS}artefact/old` }, eventId: { value: 'old' }, kind: { value: 'note' }, created: { value: '2026-07-12T00:00:00.000Z' } },
            { s: { value: `${NS}artefact/new` }, eventId: { value: 'new' }, kind: { value: 'note' }, created: { value: '2026-07-14T00:00:00.000Z' } },
            { s: { value: `${NS}artefact/mid` }, eventId: { value: 'mid' }, kind: { value: 'note' }, created: { value: '2026-07-13T00:00:00.000Z' } }
          ]
        }
      };
    }
  };
  const client = new DkgClient({ contextGraph: 'tracaplot', dkgReads: true }, { adapterClient: adapter });
  const items = await client.queryRecentArtefacts({ limit: 3 });
  assert.deepEqual(items.map((item) => item.eventId), ['new', 'mid', 'old']);
  assert.ok(items.every((item) => item.created));
  assert.equal(calls.length, 2);
  assert.match(calls[0], /GROUP BY \?s/);
  assert.match(calls[1], /VALUES \?s/);
});

test('queryRecentArtefacts pages distinct subjects before hydrating noisy fields', async () => {
  const subjects = Array.from({ length: 6 }, (_, index) => `${NS}artefact/item-${index + 1}`);
  const adapter = {
    async query(sparql) {
      if (/GROUP BY \?s/.test(sparql)) {
        return {
          result: {
            bindings: subjects.map((subject, index) => ({
              s: { value: subject },
              created: { value: `2026-07-${String(14 - index).padStart(2, '0')}T00:00:00.000Z` }
            }))
          }
        };
      }
      const bindings = [];
      subjects.forEach((subject, index) => {
        const width = index === 0 ? 13 : 1;
        for (let topic = 0; topic < width; topic += 1) {
          for (let evidence = 0; evidence < width; evidence += 1) {
            bindings.push({
              s: { value: subject },
              eventId: { value: `item-${index + 1}` },
              kind: { value: 'note' },
              created: { value: `2026-07-${String(14 - index).padStart(2, '0')}T00:00:00.000Z` },
              topic: { value: `topic-${topic}` },
              evidenceText: { value: `evidence-${evidence}` }
            });
          }
        }
      });
      return { result: { bindings } };
    }
  };
  const client = new DkgClient({ contextGraph: 'tracaplot', dkgReads: true }, { adapterClient: adapter });
  const items = await client.queryRecentArtefacts({ limit: 6 });
  assert.deepEqual(items.map((item) => item.eventId), ['item-1', 'item-2', 'item-3', 'item-4', 'item-5', 'item-6']);
  assert.equal(items[0].topics.length, 13);
  assert.equal(items[0].evidence.length, 13);
});
