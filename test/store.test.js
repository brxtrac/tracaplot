import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventStore } from '../src/store.js';

test('EventStore append, metrics, polling, and recent messages', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tracaplot-store-'));
  const path = join(dir, 'events.sqlite');
  try {
    const store = new EventStore(path);
    const { inserted } = store.append({
      id: 'e1',
      event_type: 'conversation_artefact',
      timestamp: new Date().toISOString(),
      payload: { artefact_kind: 'note' }
    }, { dedupeKey: 'k1' });
    assert.equal(inserted, true);
    const again = store.append({
      id: 'e2',
      event_type: 'conversation_artefact',
      timestamp: new Date().toISOString(),
      payload: { artefact_kind: 'note' }
    }, { dedupeKey: 'k1' });
    assert.equal(again.inserted, false);
    store.append({
      id: 'other-community',
      event_type: 'conversation_artefact',
      timestamp: new Date().toISOString(),
      payload: { artefact_kind: 'note', community_id: '-2' }
    });
    store.append({
      id: 'this-community',
      event_type: 'conversation_artefact',
      timestamp: new Date().toISOString(),
      payload: { artefact_kind: 'note', community_id: '-1' }
    });
    assert.deepEqual(store.recentByType('conversation_artefact', 50, '-1').map((event) => event.id), ['this-community']);

    store.incrementMetric('artefacts_local', 2);
    assert.equal(store.metrics().artefacts_local, 2);

    store.initializePollingOffset('botA', 10);
    assert.equal(store.pollingOffset('botA'), 10);

    store.rememberRecentMessage({
      chat: { id: -1 },
      message_id: 5,
      from: { id: 1, username: 'u' },
      text: 'What is DKG?'
    });
    const recent = store.recentMessages(-1, 5);
    assert.equal(recent.length, 1);
    assert.match(recent[0].text, /DKG/);

    assert.deepEqual(store.getChatSettings(-1), {
      observe: true,
      recap: 'off',
      topics: [],
      recap_last_at: ''
    });
    const enabledAt = new Date('2026-07-01T00:00:00.000Z');
    const settings = store.setChatSettings(-1, {
      observe: false,
      recap: 'daily',
      topics: ['DKG', 'dkg', 'origintrail', 'bad topic']
    }, enabledAt);
    assert.deepEqual(settings, {
      observe: false,
      recap: 'daily',
      topics: ['dkg', 'origintrail'],
      recap_last_at: enabledAt.toISOString()
    });
    assert.equal(store.dueRecapChats(new Date('2026-07-01T23:59:59.000Z')).length, 0);
    assert.equal(store.dueRecapChats(new Date('2026-07-02T00:00:00.000Z')).length, 1);
    const recapClaim = store.claimRecap(-1, new Date('2026-07-02T00:00:00.000Z'));
    assert.equal(recapClaim.since, enabledAt.toISOString());
    assert.equal(store.claimRecap(-1, new Date('2026-07-02T00:00:01.000Z')), false);
    assert.equal(store.failRecap(recapClaim, 'retry'), true);
    const retryClaim = store.claimRecap(-1, new Date('2026-07-02T00:00:02.000Z'));
    assert.equal(retryClaim.since, enabledAt.toISOString());
    assert.equal(store.completeRecap(retryClaim, new Date('2026-07-02T00:00:02.000Z')), true);
    assert.equal(store.claimRecap(-1, new Date('2026-07-02T00:00:03.000Z')), false);

    store.db.prepare('INSERT OR IGNORE INTO chat_settings (chat_id, settings, updated_at) VALUES (?, ?, ?)')
      .run('-3', JSON.stringify({ observe: true, recap: 'daily', topics: [], recap_last_at: '' }), enabledAt.toISOString());
    const legacyClaim = store.claimRecap(-3, new Date('2026-07-02T00:00:00.000Z'));
    assert.equal(legacyClaim.since, '2026-07-01T00:00:00.000Z');

    store.recordContribution(-1, { id: 22, username: 'helper' }, { helpful: true });
    store.recordContribution(-1, { id: 22, username: 'helper' });
    assert.deepEqual(store.trustScore(-1, 22), {
      points: 3,
      contributions: 2,
      helpfulReplies: 1
    });
    assert.deepEqual(store.aggregateTrustScore(22), {
      points: 3,
      contributions: 2,
      helpfulReplies: 1
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
