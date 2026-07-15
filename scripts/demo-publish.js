#!/usr/bin/env node
/**
 * Loop 1 verification: publish sample Conversation Artefacts to the TRACaPlot Context Graph
 * and query them back from DKG Shared Working Memory.
 */
import { randomUUID } from 'node:crypto';
import { loadConfig, validateDkgPseudonymKey } from '../src/config.js';
import { DkgClient } from '../src/dkg-client.js';
import { buildArtefactEvent } from '../src/artefacts.js';
import { EventStore } from '../src/store.js';

const config = loadConfig();
validateDkgPseudonymKey(config);

const dkg = new DkgClient(config);
const store = new EventStore(config.databasePath, { legacyPath: config.legacyStorePath });

const samples = [
  buildArtefactEvent({
    id: randomUUID(),
    kind: 'qa',
    question: 'What is a DKG v10 Context Graph?',
    answer: 'A named knowledge space on OriginTrail DKG v10 that holds Working Memory, Shared Working Memory, and optional Verified Memory for a community or agent.',
    chat: { id: 'demo-chat', title: 'TRACaPlot demo', type: 'supergroup' },
    user: { id: 'demo-user', username: 'demo_helper' },
    messageIds: [1001, 1002],
    agentDid: config.agentDid,
    communityId: config.communityId || 'demo-chat',
    communityName: config.communityName || 'TRACaPlot demo',
    policyId: config.policyId,
    provenance: 'test_seed',
    testMode: true,
    redact: true
  }),
  buildArtefactEvent({
    id: randomUUID(),
    kind: 'announcement',
    summary: 'Announcement: @TRACaPlot_bot is now observing OriginTrail community conversations and publishing structured memory into the tracaplot Context Graph.',
    chat: { id: 'demo-chat', title: 'TRACaPlot demo', type: 'supergroup' },
    user: { id: 'demo-admin', username: 'demo_admin' },
    messageIds: [1003],
    agentDid: config.agentDid,
    communityId: config.communityId || 'demo-chat',
    communityName: config.communityName || 'TRACaPlot demo',
    policyId: config.policyId,
    provenance: 'test_seed',
    testMode: true,
    redact: true
  }),
  buildArtefactEvent({
    id: randomUUID(),
    kind: 'decision',
    summary: 'Decision: TRACaPlot will write Conversation Artefacts to Shared Working Memory first; Verified Memory publishing stays optional and operator-gated.',
    chat: { id: 'demo-chat', title: 'TRACaPlot demo', type: 'supergroup' },
    user: { id: 'demo-lead', username: 'demo_lead' },
    messageIds: [1004],
    agentDid: config.agentDid,
    communityId: config.communityId || 'demo-chat',
    communityName: config.communityName || 'TRACaPlot demo',
    policyId: config.policyId,
    provenance: 'test_seed',
    testMode: true,
    redact: true
  })
];

console.log(`DKG node: ${config.dkgNodeUrl}`);
console.log(`Context graph: ${config.contextGraph}`);

const status = await dkg.runtimeStatus();
console.log('Runtime status:', JSON.stringify(status, null, 2));
if (!status.ok) {
  console.error('DKG runtime not healthy enough for demo publish.');
  process.exitCode = 1;
}

await dkg.ensureContextGraph();
console.log('Context graph ensured.');

const published = [];
for (const event of samples) {
  store.append(event, { dedupeKey: `demo:${event.id}` });
  const result = await dkg.writeArtefact(event);
  published.push({
    id: event.id,
    kind: event.payload.artefact_kind,
    graph: result.graph,
    assertionName: result.assertionName,
    triplesWritten: result.triplesWritten
  });
  console.log(`Published ${event.payload.artefact_kind} ${event.id} -> ${result.graph}`);
}

// Give the daemon a brief moment, then query
await new Promise((resolve) => setTimeout(resolve, 1500));
let recent = [];
try {
  recent = await dkg.queryRecentArtefacts({ limit: 10 });
} catch (error) {
  console.error(`Query failed: ${error instanceof Error ? error.message : String(error)}`);
}

const textHits = await dkg.queryByText('Context Graph Shared Working Memory', { limit: 5 }).catch((error) => {
  console.error(`Text query failed: ${error instanceof Error ? error.message : String(error)}`);
  return [];
});

console.log(JSON.stringify({
  published,
  queryRecentCount: recent.length,
  queryRecentSample: recent.slice(0, 3),
  textHits
}, null, 2));

if (!published.length) {
  process.exitCode = 1;
} else {
  console.log('Demo publish completed successfully.');
}
