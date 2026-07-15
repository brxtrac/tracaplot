import test from 'node:test';
import assert from 'node:assert/strict';
import { buildArtefactEvent, extractArtefactsFromMessage, ARTEFACT_KINDS } from '../src/artefacts.js';

test('buildArtefactEvent creates a conversation_artefact with required fields', () => {
  const event = buildArtefactEvent({
    kind: 'qa',
    question: 'What is a Context Graph?',
    answer: 'A DKG v10 named knowledge space for shared memory.',
    chat: { id: '-1001', title: 'OriginTrail', type: 'supergroup' },
    user: { id: '42', username: 'alice' },
    messageIds: [10, 11],
    agentDid: 'did:dkg:agent:tracaplot'
  });
  assert.equal(event.event_type, 'conversation_artefact');
  assert.equal(event.payload.artefact_kind, 'qa');
  assert.ok(event.payload.confidence >= 55);
  assert.equal(event.payload.lifecycle_stage, 'shared_memory');
  assert.match(event.payload.source_message_text_excerpt, /Context Graph/i);
  assert.ok(ARTEFACT_KINDS.includes(event.payload.artefact_kind));
});

test('buildArtefactEvent redacts every shared text field when enabled', () => {
  const privateText = '@alice https://secret.example/path 0x1234567890123456789012345678901234567890';
  const event = buildArtefactEvent({
    kind: 'decision',
    title: `Decision for ${privateText}`,
    summary: `Summary for ${privateText}`,
    question: `Question for ${privateText}?`,
    answer: `Answer for ${privateText}`,
    text: `Evidence for ${privateText}`,
    redact: true
  });
  for (const field of ['title', 'summary', 'question', 'answer', 'source_message_text_excerpt']) {
    assert.doesNotMatch(event.payload[field], /@alice|secret\.example|0x1234567890123456789012345678901234567890/);
  }
  assert.equal(event.payload.redaction_enabled, true);
});

test('extractArtefactsFromMessage detects Q&A reply pairs', () => {
  const parent = {
    message_id: 1,
    chat: { id: '-1002', title: 'OT', type: 'supergroup' },
    from: { id: '1', username: 'bob' },
    text: 'What is OriginTrail DKG v10?'
  };
  const reply = {
    message_id: 2,
    chat: parent.chat,
    from: { id: '2', username: 'carol' },
    text: 'DKG v10 is the latest OriginTrail knowledge graph with Context Graphs and Shared Working Memory.',
    reply_to_message: parent
  };
  const artefacts = extractArtefactsFromMessage(reply, {
    recent: [{ message_id: 1, text: parent.text }],
    config: { artefactMinConfidence: 50, agentDid: 'did:dkg:agent:tracaplot' }
  });
  assert.equal(artefacts.length, 1);
  assert.equal(artefacts[0].payload.artefact_kind, 'qa');
  assert.match(artefacts[0].payload.question, /OriginTrail/i);
  assert.match(artefacts[0].payload.answer, /Context Graphs/i);
});

test('question-only messages wait for a substantive answer', () => {
  const message = {
    message_id: 4,
    chat: { id: '-1002', title: 'OT', type: 'supergroup' },
    from: { id: '1', username: 'bob' },
    text: 'How does OriginTrail DKG publish knowledge into a Context Graph?'
  };
  assert.deepEqual(extractArtefactsFromMessage(message, {
    config: { artefactMinConfidence: 50, agentDid: 'did:dkg:agent:tracaplot' }
  }), []);
});

test('extractArtefactsFromMessage detects announcements', () => {
  const message = {
    message_id: 9,
    chat: { id: '-1003', title: 'OT', type: 'supergroup' },
    from: { id: '9', username: 'mod' },
    text: 'Announcement: we are launching the new OriginTrail MCP tools next week.'
  };
  const artefacts = extractArtefactsFromMessage(message, {
    config: { artefactMinConfidence: 40, agentDid: 'did:dkg:agent:tracaplot' }
  });
  assert.equal(artefacts.length, 1);
  assert.equal(artefacts[0].payload.artefact_kind, 'announcement');
});

test('noise and short messages are ignored', () => {
  const message = {
    message_id: 3,
    chat: { id: '-1004', type: 'supergroup' },
    from: { id: '3', username: 'x' },
    text: 'lol'
  };
  assert.deepEqual(extractArtefactsFromMessage(message, { config: { artefactMinConfidence: 40 } }), []);
});

test('short conversational replies do not become Q&A artefacts', () => {
  const message = {
    message_id: 11,
    chat: { id: '-1005', type: 'supergroup' },
    from: { id: '4', username: 'reader' },
    text: 'Thanks, that makes sense now.',
    reply_to_message: { message_id: 10, text: 'What is a Context Graph?' }
  };
  assert.deepEqual(extractArtefactsFromMessage(message, { config: { artefactMinConfidence: 40 } }), []);
});

test('extractArtefactsFromMessage clusters a two-level reply thread', () => {
  const recent = [
    { message_id: 20, text: 'How does DKG Shared Working Memory publish knowledge?' },
    {
      message_id: 21,
      text: 'The agent first creates a Knowledge Asset draft.',
      reply_to_message_id: 20
    }
  ];
  const message = {
    message_id: 22,
    chat: { id: '-1006', title: 'OT', type: 'supergroup' },
    from: { id: '5', username: 'builder' },
    text: 'Then it seals and shares the complete asset into DKG Shared Working Memory.',
    reply_to_message: {
      message_id: 21,
      text: recent[1].text
    }
  };
  const artefacts = extractArtefactsFromMessage(message, {
    recent,
    config: { artefactMinConfidence: 50, agentDid: 'did:dkg:agent:tracaplot' }
  });
  assert.equal(artefacts.length, 1);
  assert.equal(artefacts[0].payload.artefact_kind, 'qa');
  assert.deepEqual(artefacts[0].payload.message_ids, ['20', '21', '22']);
  assert.match(artefacts[0].payload.answer, /creates a Knowledge Asset draft.*seals and shares/i);
});

test('announcement title prefix is not doubled', () => {
  const event = buildArtefactEvent({
    kind: 'announcement',
    summary: 'Announcement: OriginTrail DKG maintenance begins next week.'
  });
  assert.equal(event.payload.title, 'Announcement: OriginTrail DKG maintenance begins next week.');
});
