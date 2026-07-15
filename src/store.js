import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const CLAIM_TTL_MS = 5 * 60 * 1000;
const RECAP_INTERVAL_MS = Object.freeze({
  daily: 24 * 60 * 60 * 1000,
  weekly: 7 * 24 * 60 * 60 * 1000
});

function normalizeTopics(topics) {
  if (!Array.isArray(topics)) return [];
  return [...new Set(topics
    .map((topic) => String(topic).trim().toLowerCase())
    .filter((topic) => /^[\p{L}\p{N}][\p{L}\p{N}_-]{1,39}$/u.test(topic)))]
    .slice(0, 8);
}

function normalizeChatSettings(settings = {}) {
  return {
    observe: settings.observe !== false,
    recap: ['daily', 'weekly'].includes(settings.recap) ? settings.recap : 'off',
    topics: normalizeTopics(settings.topics),
    recap_last_at: Number.isFinite(Date.parse(settings.recap_last_at || '')) ? settings.recap_last_at : ''
  };
}

function sqlitePath(path) {
  return path.endsWith('.jsonl') ? path.replace(/\.jsonl$/i, '.sqlite') : path;
}

function legacyEventId(path, index, line) {
  return `legacy:${createHash('sha256').update(`${path}:${index}:${line}`).digest('hex')}`;
}

export class EventStore {
  constructor(path, options = {}) {
    if (!path || path === '.' || path.endsWith('/')) throw new Error('EventStore path must be a file path');
    const requestedPath = resolve(path);
    this.legacyPath = options.legacyPath ? resolve(options.legacyPath) : requestedPath.endsWith('.jsonl') ? requestedPath : '';
    this.path = resolve(sqlitePath(requestedPath));
    mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(this.path);
    this.eventsCache = null;
    this.eventsDataVersion = null;
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA foreign_keys = ON;
      PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS events (
        sequence INTEGER PRIMARY KEY AUTOINCREMENT,
        id TEXT NOT NULL UNIQUE,
        event_type TEXT,
        timestamp TEXT,
        dedupe_key TEXT UNIQUE,
        source_update_id INTEGER,
        body TEXT NOT NULL CHECK (json_valid(body))
      ) STRICT;
      CREATE INDEX IF NOT EXISTS events_type_timestamp ON events(event_type, timestamp);
      CREATE TABLE IF NOT EXISTS imports (
        source_path TEXT PRIMARY KEY,
        source_hash TEXT NOT NULL,
        imported_rows INTEGER NOT NULL,
        malformed_rows INTEGER NOT NULL,
        imported_at TEXT NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS polling_state (
        bot_key TEXT PRIMARY KEY,
        next_offset INTEGER NOT NULL,
        updated_at TEXT NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS telegram_updates (
        bot_key TEXT NOT NULL,
        update_id INTEGER NOT NULL,
        status TEXT NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0,
        body TEXT NOT NULL CHECK (json_valid(body)),
        error TEXT,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (bot_key, update_id)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS effects (
        effect_key TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        status TEXT NOT NULL,
        request TEXT NOT NULL CHECK (json_valid(request)),
        response TEXT CHECK (response IS NULL OR json_valid(response)),
        attempts INTEGER NOT NULL DEFAULT 0,
        error TEXT,
        updated_at TEXT NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS metrics (
        name TEXT PRIMARY KEY,
        value INTEGER NOT NULL DEFAULT 0
      ) STRICT;
      CREATE TABLE IF NOT EXISTS chat_settings (
        chat_id TEXT PRIMARY KEY,
        settings TEXT NOT NULL CHECK (json_valid(settings)),
        updated_at TEXT NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS trust_scores (
        chat_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        username TEXT NOT NULL DEFAULT '',
        points INTEGER NOT NULL DEFAULT 0,
        contributions INTEGER NOT NULL DEFAULT 0,
        helpful_replies INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (chat_id, user_id)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS recent_messages (
        chat_id TEXT NOT NULL,
        message_id INTEGER NOT NULL,
        user_id TEXT,
        username TEXT,
        text TEXT,
        reply_to_message_id INTEGER,
        observed_at TEXT NOT NULL,
        PRIMARY KEY (chat_id, message_id)
      ) STRICT;
      CREATE INDEX IF NOT EXISTS recent_messages_chat_time ON recent_messages(chat_id, observed_at);
    `);
    this.migrateSchema();
    this.insertEvent = this.db.prepare(
      'INSERT OR IGNORE INTO events (id, event_type, timestamp, dedupe_key, source_update_id, body) VALUES (?, ?, ?, ?, ?, ?)'
    );
    this.importLegacy();
  }

  migrateSchema() {
    const eventColumns = new Set(this.db.prepare('PRAGMA table_info(events)').all().map((column) => column.name));
    if (!eventColumns.has('dedupe_key')) this.db.exec('ALTER TABLE events ADD COLUMN dedupe_key TEXT');
    if (!eventColumns.has('source_update_id')) this.db.exec('ALTER TABLE events ADD COLUMN source_update_id INTEGER');
    this.db.exec(`
      CREATE UNIQUE INDEX IF NOT EXISTS events_dedupe_key ON events(dedupe_key) WHERE dedupe_key IS NOT NULL;
      PRAGMA user_version = 1;
    `);
  }

  importLegacy() {
    if (!this.legacyPath || !existsSync(this.legacyPath)) return;
    if (this.db.prepare('SELECT 1 FROM imports WHERE source_path = ?').get(this.legacyPath)) return;
    const contents = readFileSync(this.legacyPath, 'utf8');
    const hash = createHash('sha256').update(contents).digest('hex');
    let imported = 0;
    let malformed = 0;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (this.db.prepare('SELECT 1 FROM imports WHERE source_path = ?').get(this.legacyPath)) {
        this.db.exec('COMMIT');
        return;
      }
      for (const [index, line] of contents.split('\n').entries()) {
        if (!line) continue;
        try {
          const event = JSON.parse(line);
          event.id ||= legacyEventId(this.legacyPath, index + 1, line);
          const result = this.insertEvent.run(event.id, event.event_type || '', event.timestamp || '', null, null, JSON.stringify(event));
          imported += Number(result.changes || 0);
        } catch {
          malformed += 1;
        }
      }
      this.db.prepare('INSERT INTO imports (source_path, source_hash, imported_rows, malformed_rows, imported_at) VALUES (?, ?, ?, ?, ?)')
        .run(this.legacyPath, hash, imported, malformed, new Date().toISOString());
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  append(event, options = {}) {
    if (!event?.id) event.id = randomUUID();
    const result = this.insertEvent.run(
      event.id,
      event.event_type || '',
      event.timestamp || '',
      options.dedupeKey || null,
      options.sourceUpdateId ?? null,
      JSON.stringify(event)
    );
    if (Number(result.changes || 0) > 0) this.eventsCache = null;
    return { event, inserted: Number(result.changes || 0) > 0 };
  }

  all() {
    const dataVersion = Number(this.db.prepare('PRAGMA data_version').get().data_version);
    if (this.eventsCache && this.eventsDataVersion === dataVersion) return this.eventsCache;
    this.eventsCache = this.db.prepare('SELECT body FROM events ORDER BY sequence').all().map((row) => JSON.parse(row.body));
    this.eventsDataVersion = dataVersion;
    return this.eventsCache;
  }

  recentByType(eventType, limit = 50, communityId = '') {
    const scoped = String(communityId || '');
    const statement = scoped
      ? this.db.prepare("SELECT body FROM events WHERE event_type = ? AND json_extract(body, '$.payload.community_id') = ? ORDER BY sequence DESC LIMIT ?")
      : this.db.prepare('SELECT body FROM events WHERE event_type = ? ORDER BY sequence DESC LIMIT ?');
    const rows = scoped
      ? statement.all(eventType, scoped, Number(limit))
      : statement.all(eventType, Number(limit));
    return rows
      .map((row) => JSON.parse(row.body));
  }

  pollingOffset(botKey) {
    const row = this.db.prepare('SELECT next_offset FROM polling_state WHERE bot_key = ?').get(botKey);
    return row ? Number(row.next_offset) : null;
  }

  initializePollingOffset(botKey, nextOffset) {
    this.db.prepare('INSERT OR IGNORE INTO polling_state (bot_key, next_offset, updated_at) VALUES (?, ?, ?)')
      .run(botKey, Number(nextOffset), new Date().toISOString());
    return this.pollingOffset(botKey);
  }

  claimUpdate(botKey, update) {
    const now = new Date().toISOString();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const existing = this.db.prepare('SELECT status FROM telegram_updates WHERE bot_key = ? AND update_id = ?').get(botKey, update.update_id);
      if (existing?.status === 'completed') {
        this.db.exec('COMMIT');
        return 'completed';
      }
      const processing = this.db.prepare('SELECT status, updated_at FROM telegram_updates WHERE bot_key = ? AND update_id = ?').get(botKey, update.update_id);
      if (processing?.status === 'processing' && Date.now() - Date.parse(processing.updated_at || '') < CLAIM_TTL_MS) {
        this.db.exec('COMMIT');
        return 'processing';
      }
      this.db.prepare(`
        INSERT INTO telegram_updates (bot_key, update_id, status, attempts, body, updated_at)
        VALUES (?, ?, 'processing', 1, ?, ?)
        ON CONFLICT(bot_key, update_id) DO UPDATE SET status='processing', attempts=attempts+1, body=excluded.body, error=NULL, updated_at=excluded.updated_at
      `).run(botKey, update.update_id, JSON.stringify(update), now);
      this.db.exec('COMMIT');
      return 'claimed';
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  completeUpdate(botKey, updateId, nextOffset) {
    const now = new Date().toISOString();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const completed = this.db.prepare("UPDATE telegram_updates SET status='completed', error=NULL, updated_at=? WHERE bot_key=? AND update_id=? AND status='processing'").run(now, botKey, updateId);
      if (Number(completed.changes || 0) !== 1) throw new Error(`Telegram update ${updateId} is not processing`);
      this.db.prepare(`
        INSERT INTO polling_state (bot_key, next_offset, updated_at) VALUES (?, ?, ?)
        ON CONFLICT(bot_key) DO UPDATE SET next_offset=MAX(next_offset, excluded.next_offset), updated_at=excluded.updated_at
      `).run(botKey, Number(nextOffset), now);
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  failUpdate(botKey, updateId, error) {
    this.db.prepare("UPDATE telegram_updates SET status='failed', error=?, updated_at=? WHERE bot_key=? AND update_id=? AND status='processing'")
      .run(String(error || '').slice(0, 500), new Date().toISOString(), botKey, updateId);
  }

  beginEffect(key, kind, request) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const serializedRequest = JSON.stringify(request);
      const row = this.db.prepare('SELECT kind, status, request, response, updated_at FROM effects WHERE effect_key = ?').get(key);
      if (row && (row.kind !== kind || row.request !== serializedRequest)) {
        throw new Error(`Effect key reuse with different request: ${key}`);
      }
      if (row?.status === 'completed') {
        this.db.exec('COMMIT');
        return { completed: true, response: row.response ? JSON.parse(row.response) : null };
      }
      if (row?.status === 'running' && Date.now() - Date.parse(row.updated_at || '') < CLAIM_TTL_MS) {
        this.db.exec('COMMIT');
        return { completed: false, inProgress: true };
      }
      const now = new Date().toISOString();
      this.db.prepare(`
        INSERT INTO effects (effect_key, kind, status, request, attempts, updated_at) VALUES (?, ?, 'running', ?, 1, ?)
        ON CONFLICT(effect_key) DO UPDATE SET status='running', request=excluded.request, attempts=attempts+1, error=NULL, updated_at=excluded.updated_at
      `).run(key, kind, serializedRequest, now);
      this.db.exec('COMMIT');
      return { completed: false, inProgress: false };
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  completeEffect(key, response) {
    return Number(this.db.prepare("UPDATE effects SET status='completed', response=?, error=NULL, updated_at=? WHERE effect_key=? AND status='running'")
      .run(JSON.stringify(response ?? null), new Date().toISOString(), key).changes || 0) === 1;
  }

  failEffect(key, error) {
    this.db.prepare("UPDATE effects SET status='failed', error=?, updated_at=? WHERE effect_key=? AND status='running'")
      .run(String(error || '').slice(0, 500), new Date().toISOString(), key);
  }

  incrementMetric(name, amount = 1) {
    this.db.prepare('INSERT INTO metrics (name, value) VALUES (?, ?) ON CONFLICT(name) DO UPDATE SET value=value+excluded.value')
      .run(name, Number(amount));
  }

  metrics() {
    return Object.fromEntries(this.db.prepare('SELECT name, value FROM metrics ORDER BY name').all().map((row) => [row.name, Number(row.value)]));
  }

  rememberRecentMessage(message = {}) {
    const chatId = String(message.chat?.id || '');
    const messageId = Number(message.message_id);
    if (!chatId || !Number.isFinite(messageId)) return;
    const text = String(message.text || message.caption || '').slice(0, 2000);
    this.db.prepare(`
      INSERT INTO recent_messages (chat_id, message_id, user_id, username, text, reply_to_message_id, observed_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(chat_id, message_id) DO UPDATE SET text=excluded.text, observed_at=excluded.observed_at
    `).run(
      chatId,
      messageId,
      String(message.from?.id || ''),
      String(message.from?.username || ''),
      text,
      message.reply_to_message?.message_id ?? null,
      new Date().toISOString()
    );
    // Keep a rolling window per chat
    this.db.prepare(`
      DELETE FROM recent_messages
      WHERE chat_id = ? AND message_id NOT IN (
        SELECT message_id FROM recent_messages
        WHERE chat_id = ?
        ORDER BY observed_at DESC, message_id DESC
        LIMIT 200
      )
    `).run(chatId, chatId);
  }

  recentMessages(chatId, limit = 30) {
    return this.db.prepare(`
      SELECT chat_id, message_id, user_id, username, text, reply_to_message_id, observed_at
      FROM recent_messages
      WHERE chat_id = ?
      ORDER BY observed_at DESC, message_id DESC
      LIMIT ?
    `).all(String(chatId), Number(limit));
  }

  getChatSettings(chatId) {
    const row = this.db.prepare('SELECT settings FROM chat_settings WHERE chat_id = ?').get(String(chatId));
    return normalizeChatSettings(row ? JSON.parse(row.settings) : {});
  }

  setChatSettings(chatId, settings = {}, now = new Date()) {
    const current = this.getChatSettings(chatId);
    const next = normalizeChatSettings({ ...current, ...settings });
    if (next.recap !== current.recap && next.recap !== 'off') next.recap_last_at = now.toISOString();
    if (next.recap === 'off') next.recap_last_at = '';
    this.db.prepare(`
      INSERT INTO chat_settings (chat_id, settings, updated_at) VALUES (?, ?, ?)
      ON CONFLICT(chat_id) DO UPDATE SET settings=excluded.settings, updated_at=excluded.updated_at
    `).run(String(chatId), JSON.stringify(next), now.toISOString());
    return next;
  }

  dueRecapChats(now = new Date()) {
    const nowMs = now.getTime();
    return this.db.prepare('SELECT chat_id, settings FROM chat_settings ORDER BY chat_id').all()
      .map((row) => ({ chatId: row.chat_id, ...normalizeChatSettings(JSON.parse(row.settings)) }))
      .filter((settings) => {
        const intervalMs = RECAP_INTERVAL_MS[settings.recap];
        const lastMs = Date.parse(settings.recap_last_at || '');
        return intervalMs && nowMs - (Number.isFinite(lastMs) ? lastMs : 0) >= intervalMs;
      });
  }

  claimRecap(chatId, now = new Date()) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const settings = this.getChatSettings(chatId);
      const intervalMs = RECAP_INTERVAL_MS[settings.recap];
      const lastMs = Date.parse(settings.recap_last_at || '');
      if (!intervalMs || now.getTime() - (Number.isFinite(lastMs) ? lastMs : 0) < intervalMs) {
        this.db.exec('COMMIT');
        return false;
      }
      const claim = {
        chatId: String(chatId),
        recap: settings.recap,
        lastSuccessfulAt: settings.recap_last_at,
        since: Number.isFinite(lastMs)
          ? new Date(lastMs).toISOString()
          : new Date(now.getTime() - intervalMs).toISOString(),
        topics: settings.topics
      };
      const request = JSON.stringify(claim);
      const effectKey = `recap:${claim.chatId}:${createHash('sha256').update(request).digest('hex').slice(0, 24)}`;
      const existing = this.db.prepare('SELECT kind, status, request, updated_at FROM effects WHERE effect_key = ?').get(effectKey);
      if (existing && (existing.kind !== 'recap' || existing.request !== request)) {
        throw new Error(`Effect key reuse with different request: ${effectKey}`);
      }
      if (existing?.status === 'completed' || (
        existing?.status === 'running'
        && now.getTime() - Date.parse(existing.updated_at || '') < CLAIM_TTL_MS
      )) {
        this.db.exec('COMMIT');
        return false;
      }
      this.db.prepare(`
        INSERT INTO effects (effect_key, kind, status, request, attempts, updated_at)
        VALUES (?, 'recap', 'running', ?, 1, ?)
        ON CONFLICT(effect_key) DO UPDATE SET status='running', attempts=attempts+1, error=NULL, updated_at=excluded.updated_at
      `).run(effectKey, request, now.toISOString());
      this.db.exec('COMMIT');
      return { ...claim, effectKey };
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  completeRecap(claim, now = new Date()) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const completed = this.db.prepare("UPDATE effects SET status='completed', response=?, error=NULL, updated_at=? WHERE effect_key=? AND kind='recap' AND status='running'")
        .run(JSON.stringify({ sentAt: now.toISOString() }), now.toISOString(), claim.effectKey);
      if (Number(completed.changes || 0) !== 1) {
        this.db.exec('ROLLBACK');
        return false;
      }
      const settings = this.getChatSettings(claim.chatId);
      if (settings.recap === claim.recap && settings.recap_last_at === claim.lastSuccessfulAt) {
        settings.recap_last_at = now.toISOString();
        this.db.prepare('UPDATE chat_settings SET settings = ?, updated_at = ? WHERE chat_id = ?')
          .run(JSON.stringify(settings), now.toISOString(), claim.chatId);
      }
      this.db.exec('COMMIT');
      return true;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  failRecap(claim, error) {
    return Number(this.db.prepare("UPDATE effects SET status='failed', error=?, updated_at=? WHERE effect_key=? AND kind='recap' AND status='running'")
      .run(String(error || '').slice(0, 500), new Date().toISOString(), claim.effectKey).changes || 0) === 1;
  }

  recordContribution(chatId, user = {}, { helpful = false } = {}) {
    const userId = String(user.id || '');
    if (!userId) return null;
    const points = helpful ? 2 : 1;
    this.db.prepare(`
      INSERT INTO trust_scores (chat_id, user_id, username, points, contributions, helpful_replies, updated_at)
      VALUES (?, ?, ?, ?, 1, ?, ?)
      ON CONFLICT(chat_id, user_id) DO UPDATE SET
        username=excluded.username,
        points=points+excluded.points,
        contributions=contributions+1,
        helpful_replies=helpful_replies+excluded.helpful_replies,
        updated_at=excluded.updated_at
    `).run(
      String(chatId),
      userId,
      String(user.username || '').slice(0, 64),
      points,
      helpful ? 1 : 0,
      new Date().toISOString()
    );
    return this.trustScore(chatId, userId);
  }

  trustScore(chatId, userId) {
    const row = this.db.prepare(`
      SELECT points, contributions, helpful_replies
      FROM trust_scores WHERE chat_id = ? AND user_id = ?
    `).get(String(chatId), String(userId));
    return row ? {
      points: Number(row.points),
      contributions: Number(row.contributions),
      helpfulReplies: Number(row.helpful_replies)
    } : { points: 0, contributions: 0, helpfulReplies: 0 };
  }

  aggregateTrustScore(userId) {
    const row = this.db.prepare(`
      SELECT COALESCE(SUM(points), 0) AS points,
             COALESCE(SUM(contributions), 0) AS contributions,
             COALESCE(SUM(helpful_replies), 0) AS helpful_replies
      FROM trust_scores WHERE user_id = ?
    `).get(String(userId));
    return {
      points: Number(row.points),
      contributions: Number(row.contributions),
      helpfulReplies: Number(row.helpful_replies)
    };
  }
}
