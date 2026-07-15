import { createHash } from 'node:crypto';
import { buildArtefactEvent, extractArtefactsFromMessage, artefactToLocalSummary } from './artefacts.js';

const POLLING_BACKOFF_BASE_MS = 1000;
const POLLING_BACKOFF_MAX_MS = 60_000;
const POLLING_ERROR_LOG_INTERVAL_MS = 60_000;

export const TELEGRAM_COMMANDS = [
  { command: 'start', description: 'Open community assistant' },
  { command: 'ask', description: 'Ask community memory' }
];

export const TELEGRAM_PRIVATE_COMMANDS = [
  ...TELEGRAM_COMMANDS,
  { command: 'teach', description: 'Add a reviewed community answer' }
];

export const TELEGRAM_ADMIN_COMMANDS = [
  ...TELEGRAM_COMMANDS,
  { command: 'settings', description: 'Manage community memory' }
];

export const TELEGRAM_BOT_NAME = 'TRACaPlot';
export const TELEGRAM_SHORT_DESCRIPTION = 'Telegram community assistant for useful answers, decisions, updates, and milestones.';
export const TELEGRAM_DESCRIPTION = [
  'TRACaPlot helps Telegram communities save and find useful knowledge from their conversations.',
  '',
  'It stays quiet in groups unless asked. Browse community answers, decisions, updates, and milestones, or ask a question grounded in published OriginTrail DKG memory.',
  '',
  'Use /start to open the community assistant.'
].join('\n');

const RECENT_PAGE_SIZE = 5;
const MEMORY_KIND_DISPLAY = Object.freeze({
  qa: { emoji: '💬', label: 'Community answer', plural: 'Answers' },
  announcement: { emoji: '📣', label: 'Community update', plural: 'Updates' },
  decision: { emoji: '🤝', label: 'Community decision', plural: 'Decisions' },
  timeline: { emoji: '🗺️', label: 'Milestone', plural: 'Milestones' },
  note: { emoji: '💡', label: 'Community note', plural: 'Notes' }
});

function kindDisplay(kind = '') {
  return MEMORY_KIND_DISPLAY[kind] || { emoji: '🧠', label: 'Community memory', plural: 'Memory' };
}

function abortableSleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
      return;
    }
    const timer = setTimeout(resolve, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function pollingFailureKind(error) {
  const message = error instanceof Error ? error.message : String(error || '');
  if (/timeout|timed?\s*out|aborted due to timeout/i.test(message)) return 'timeout';
  if (/econnreset|econnrefused|enetunreach|socket|fetch failed/i.test(message)) return 'network';
  if (/429|too many requests/i.test(message)) return 'rate_limit';
  return 'other';
}

function isPrivateChat(chat = {}) {
  return chat.type === 'private';
}

function isGroupChat(chat = {}) {
  return chat.type === 'group' || chat.type === 'supergroup';
}

function commandMatch(text = '', command = '', botUsername = '') {
  const escaped = command.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const user = botUsername ? botUsername.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') : '[A-Za-z0-9_]+';
  const re = new RegExp(`^/${escaped}(?:@${user})?(?:\\s+|$)`, 'i');
  return re.test(String(text || '').trim());
}

function stripCommand(text = '', command = '', botUsername = '') {
  const escaped = command.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const user = botUsername ? botUsername.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') : '[A-Za-z0-9_]+';
  return String(text || '').replace(new RegExp(`^/${escaped}(?:@${user})?\\s*`, 'i'), '').trim();
}

function mainMenuKeyboard() {
  return {
    inline_keyboard: [
      [
        { text: '🧠 Browse memory', callback_data: 'menu:recent' },
        { text: '🔍 Ask community', callback_data: 'menu:ask' }
      ],
      [
        { text: '✍️ Add an answer', callback_data: 'menu:teach' },
        { text: '📡 Service status', callback_data: 'menu:status' }
      ],
      [{ text: '❓ How it works', callback_data: 'menu:help' }],
      [{ text: '⚙️ Admin settings', callback_data: 'menu:settings' }],
      [{ text: '✕ Close', callback_data: 'menu:close' }]
    ]
  };
}

function recentKeyboard({ page = 0, kind = '', hasNext = false } = {}) {
  const kindValue = kind || 'all';
  const navigation = [];
  if (page > 0) navigation.push({ text: '⬅️ Back', callback_data: `recent:${kindValue}:${page - 1}` });
  if (hasNext) navigation.push({ text: 'Next ➡️', callback_data: `recent:${kindValue}:${page + 1}` });
  return {
    inline_keyboard: [
      [
        { text: `${kind === 'qa' ? '✓ ' : ''}💬 Answers`, callback_data: 'recent:qa:0' },
        { text: `${kind === 'decision' ? '✓ ' : ''}🤝 Decisions`, callback_data: 'recent:decision:0' }
      ],
      [
        { text: `${kind === 'announcement' ? '✓ ' : ''}📣 Updates`, callback_data: 'recent:announcement:0' },
        { text: `${kind === 'timeline' ? '✓ ' : ''}🗺️ Milestones`, callback_data: 'recent:timeline:0' }
      ],
      [
        { text: `${kind === 'note' ? '✓ ' : ''}💡 Notes`, callback_data: 'recent:note:0' },
        { text: `${kind ? '' : '✓ '}🧠 All memory`, callback_data: 'recent:all:0' }
      ],
      ...(navigation.length ? [navigation] : []),
      [
        { text: '⌂ Main menu', callback_data: 'menu:start' },
        { text: '✕ Close', callback_data: 'menu:close' }
      ]
    ]
  };
}

function settingsKeyboard(settings = {}) {
  const recap = settings.recap || 'off';
  return {
    inline_keyboard: [
      [{
        text: `${settings.observe === false ? '⚪' : '🟢'} Observe ${settings.observe === false ? 'off' : 'on'}`,
        callback_data: `settings:observe:${settings.observe === false ? 'on' : 'off'}`
      }],
      [
        { text: `${recap === 'off' ? '✓ ' : ''}🔇 Recap off`, callback_data: 'settings:recap:off' },
        { text: `${recap === 'daily' ? '✓ ' : ''}☀️ Daily`, callback_data: 'settings:recap:daily' },
        { text: `${recap === 'weekly' ? '✓ ' : ''}🗓️ Weekly`, callback_data: 'settings:recap:weekly' }
      ],
      [
        { text: '⌂ Main menu', callback_data: 'menu:start' },
        { text: '✕ Close', callback_data: 'menu:close' }
      ]
    ]
  };
}

function displayDate(value = '') {
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) ? new Date(timestamp).toISOString().slice(0, 10) : '';
}

export class TracaplotBot {
  constructor({ config, dkg, store }) {
    this.config = config;
    this.dkg = dkg;
    this.store = store;
    this.botKey = createHash('sha256').update(config.telegramToken || 'missing').digest('hex').slice(0, 16);
    this.offset = this.store.pollingOffset?.(this.botKey) ?? 0;
    this.botUser = null;
    this.pollingFailureCount = 0;
    this.lastPollingErrorLogAt = 0;
    this.seenChats = new Map();
  }

  async call(method, payload = {}, { signal } = {}) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), this.config.telegramTimeoutMs || 30000);
    const onAbort = () => controller.abort();
    signal?.addEventListener('abort', onAbort, { once: true });
    try {
      const response = await fetch(`https://api.telegram.org/bot${this.config.telegramToken}/${method}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
        signal: controller.signal
      });
      const body = await response.json();
      if (!body.ok) {
        throw new Error(`Telegram ${method} failed: ${body.description || response.status}`);
      }
      return body.result;
    } finally {
      clearTimeout(timeout);
      signal?.removeEventListener('abort', onAbort);
    }
  }

  async sendMessage(chatId, text, extra = {}) {
    return this.call('sendMessage', {
      chat_id: chatId,
      text,
      disable_web_page_preview: true,
      ...extra
    });
  }

  async renderMenu(message, text, extra = {}) {
    if (!message.editMessageId) return this.sendMessage(message.chat.id, text, extra);
    try {
      return await this.call('editMessageText', {
        chat_id: message.chat.id,
        message_id: message.editMessageId,
        text,
        disable_web_page_preview: true,
        ...extra
      });
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      if (/message is not modified/i.test(detail)) return null;
      if (/message (?:to edit )?not found|message can't be edited|message can not be edited/i.test(detail)) {
        return this.sendMessage(message.chat.id, text, extra);
      }
      throw error;
    }
  }

  /**
   * Silent-by-default gate. Group messages only get a reply when explicitly allowed.
   */
  maySpeak(chat, { explicit = false } = {}) {
    if (isPrivateChat(chat)) return true;
    if (explicit) return true;
    if (this.config.silentByDefault !== false) return false;
    return true;
  }

  configuredAdmin(user = {}) {
    const ids = this.config.adminIds || new Set();
    return ids.has(String(user.id || ''));
  }

  async isChatAdmin(chat = {}, user = {}) {
    if (this.configuredAdmin(user)) return true;
    if (!isGroupChat(chat) || !user.id) return false;
    try {
      const member = await this.call('getChatMember', { chat_id: chat.id, user_id: user.id });
      return member?.status === 'creator' || member?.status === 'administrator';
    } catch (error) {
      console.error(`Admin check failed for chat ${chat.id}: ${error instanceof Error ? error.message : String(error)}`);
      return false;
    }
  }

  async handleMessage(message = {}) {
    if (!message?.chat) return;
    this.seenChats.set(String(message.chat.id), {
      id: message.chat.id,
      title: message.chat.title || message.chat.username || '',
      type: message.chat.type
    });

    const text = String(message.text || message.caption || '');
    const botUsername = this.botUser?.username || this.config.botUsername || '';

    // Always remember group traffic for artefact extraction context
    if (isGroupChat(message.chat) && this.config.observeGroups !== false) {
      const settings = this.store.getChatSettings(message.chat.id);
      if (settings.observe !== false) {
        this.store.rememberRecentMessage(message);
        await this.maybeExtractAndPublish(message, settings);
      }
    }

    // Commands — only speak when command/explicit
    if (commandMatch(text, 'start', botUsername)) {
      if (!this.maySpeak(message.chat, { explicit: true })) return;
      await this.replyStart(message);
      return;
    }
    if (commandMatch(text, 'help', botUsername)) {
      if (!this.maySpeak(message.chat, { explicit: true })) return;
      await this.replyHelp(message);
      return;
    }
    if (commandMatch(text, 'status', botUsername)) {
      if (!this.maySpeak(message.chat, { explicit: true })) return;
      await this.replyStatus(message);
      return;
    }
    if (commandMatch(text, 'recent', botUsername)) {
      if (!this.maySpeak(message.chat, { explicit: true })) return;
      await this.replyRecent(message);
      return;
    }
    if (commandMatch(text, 'ask', botUsername)) {
      if (!this.maySpeak(message.chat, { explicit: true })) return;
      const query = stripCommand(text, 'ask', botUsername);
      await this.replyAsk(message, query);
      return;
    }
    if (commandMatch(text, 'teach', botUsername)) {
      if (!this.maySpeak(message.chat, { explicit: true })) return;
      await this.replyTeach(message, stripCommand(text, 'teach', botUsername));
      return;
    }
    if (commandMatch(text, 'settings', botUsername)) {
      if (!this.maySpeak(message.chat, { explicit: true })) return;
      await this.replySettings(message, stripCommand(text, 'settings', botUsername));
      return;
    }

    // Private free-text treated as ask in Loop 1 (minimal UX)
    if (isPrivateChat(message.chat) && text && !text.startsWith('/')) {
      await this.replyAsk(message, text);
    }
  }

  async maybeExtractAndPublish(message, settings = this.store.getChatSettings(message.chat.id)) {
    const recent = this.store.recentMessages(message.chat.id, 30);
    const artefacts = extractArtefactsFromMessage(message, {
      recent,
      config: this.config,
      minConfidence: this.config.artefactMinConfidence,
      maxTextChars: this.config.artefactMaxTextChars
    });
    for (const artefact of artefacts) {
      if (settings.topics?.length && !artefact.payload.topics.some((topic) => settings.topics.includes(topic))) {
        this.store.incrementMetric('artefacts_topic_filtered');
        continue;
      }
      const dedupeKey = `artefact:${artefact.payload.text_fingerprint}`;
      const { inserted } = this.store.append(artefact, { dedupeKey });
      if (!inserted) {
        this.store.incrementMetric('artefacts_deduped');
        continue;
      }
      this.store.incrementMetric('artefacts_local');
      try {
        const effectKey = `dkg:write:${artefact.id}`;
        const claim = this.store.beginEffect(effectKey, 'dkg_write', { eventId: artefact.id });
        if (claim.completed || claim.inProgress) continue;
        const result = await this.dkg.writeArtefact(artefact);
        this.store.completeEffect(effectKey, {
          graph: result.graph,
          assertionName: result.assertionName,
          triplesWritten: result.triplesWritten
        });
        this.store.incrementMetric('artefacts_published');
        this.store.recordContribution?.(message.chat.id, message.from, {
          helpful: artefact.payload.artefact_kind === 'qa'
        });
        console.log(`Published artefact ${artefact.id} kind=${artefact.payload.artefact_kind} graph=${result.graph}`);
      } catch (error) {
        this.store.failEffect(`dkg:write:${artefact.id}`, error instanceof Error ? error.message : String(error));
        this.store.incrementMetric('artefacts_publish_failed');
        console.error(`DKG publish failed for ${artefact.id}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }

  async replyStart(message) {
    const body = [
      '🧠 *TRACaPlot* · your Telegram community assistant',
      '',
      'I help communities save and find useful answers, decisions, updates, and milestones from their conversations.',
      '',
      'In enabled groups, I observe quietly and reply only when asked. Shared results come from published OriginTrail DKG community memory and include source context when available.',
      '',
      'Browse community memory or ask a question below.'
    ].join('\n');
    await this.renderMenu(message, body, {
      parse_mode: 'Markdown',
      reply_markup: mainMenuKeyboard()
    });
  }

  async replyHelp(message) {
    const body = [
      '❓ How TRACaPlot helps your community',
      '',
      '🧠 Saves useful answers, decisions, updates, milestones, and notes.',
      '🔇 Stays quiet in groups until someone asks it to respond.',
      '🔍 Searches published community memory with source context when available.',
      '📡 Stores shared memory in an OriginTrail DKG Context Graph.',
      '✍️ Lets members draft reviewed answers in private chat.',
      '',
      'Use /start for all actions or /ask <question> for a direct search.'
    ].join('\n');
    await this.renderMenu(message, body, { reply_markup: mainMenuKeyboard() });
  }

  async replyStatus(message) {
    const dkgStatus = await this.dkg.runtimeStatus().catch((error) => ({
      ok: false,
      error: error instanceof Error ? error.message : String(error)
    }));
    const metrics = this.store.metrics();
    const localArtefacts = this.store.recentByType('conversation_artefact', 5).length;
    const trust = isPrivateChat(message.chat)
      ? this.store.aggregateTrustScore?.(message.from?.id)
      : this.store.trustScore?.(message.chat.id, message.from?.id);
    const trustSummary = trust || { points: 0, contributions: 0 };
    const showDiagnostics = await this.isChatAdmin(message.chat, message.from);
    const body = [
      'TRACaPlot status',
      `• Bot: @${this.botUser?.username || this.config.botUsername || 'unknown'}`,
      `• Silent by default: ${this.config.silentByDefault !== false ? 'yes' : 'no'}`,
      `• Context graph: ${this.config.contextGraph}`,
      `• DKG adapter: ${dkgStatus.ok ? 'ok' : 'degraded'} ${dkgStatus.adapterVersion || ''}`.trim(),
      message.from?.id ? `• Your memory help: ${trustSummary.points} points from ${trustSummary.contributions} accepted contribution(s)` : null,
      showDiagnostics ? `• DKG node: ${this.config.dkgNodeUrl}` : null,
      showDiagnostics && dkgStatus.error ? `• DKG error: ${dkgStatus.error}` : null,
      showDiagnostics ? `• Local artefacts (sample): ${localArtefacts}` : null,
      showDiagnostics ? `• Metrics: local=${metrics.artefacts_local || 0} published=${metrics.artefacts_published || 0} failed=${metrics.artefacts_publish_failed || 0} deduped=${metrics.artefacts_deduped || 0}` : null,
      showDiagnostics ? `• Poll offset: ${this.offset}` : null,
      showDiagnostics ? `• Observed chats: ${this.seenChats.size}` : null
    ].filter(Boolean).join('\n');
    await this.renderMenu(message, body, { reply_markup: mainMenuKeyboard() });
  }

  async replySettings(message, action = '') {
    if (!await this.isChatAdmin(message.chat, message.from)) {
      await this.sendMessage(message.chat.id, '🔒 Community memory settings are for chat admins.');
      return;
    }

    const topicAction = String(action).match(/^topics?\s+(.+)$/i);
    if (topicAction) {
      const value = topicAction[1].trim();
      const topics = /^(?:off|none|clear)$/i.test(value)
        ? []
        : value.split(',').map((topic) => topic.trim()).filter(Boolean);
      const rejected = topics.filter((topic) => !/^[\p{L}\p{N}][\p{L}\p{N}_-]{1,39}$/u.test(topic));
      if (topics.length > 8 || rejected.length) {
        await this.sendMessage(message.chat.id, 'Topic filters need 2–40 letter/number characters each, comma-separated, max 8.');
        return;
      }
      this.store.setChatSettings(message.chat.id, { topics });
    } else if (action) {
      await this.sendMessage(message.chat.id, 'Use /settings topics dkg,origintrail or /settings topics off.');
      return;
    }

    const settings = this.store.getChatSettings(message.chat.id);
    const topics = settings.topics.length ? settings.topics.join(', ') : 'all topics';
    const body = [
      '⚙️ Community memory settings',
      '',
      `${settings.observe === false ? '⚪' : '🟢'} Observation: ${settings.observe === false ? 'off' : 'on'}`,
      `${settings.recap === 'off' ? '🔇' : '📬'} Grounded recap: ${settings.recap}`,
      `🏷️ Topics: ${topics}`,
      '',
      'Only admins can change these. Recaps stay off until enabled and use DKG memory only.',
      'Set filters: /settings topics dkg,origintrail'
    ].join('\n');
    await this.renderMenu(message, body, { reply_markup: settingsKeyboard(settings) });
  }

  async replyRecent(message, { page = 0, kind = '' } = {}) {
    const safePage = Math.max(0, Math.min(100, Number(page) || 0));
    const offset = safePage * RECENT_PAGE_SIZE;
    const communityId = String(this.config.communityId || message.chat?.id || '');
    let items = [];
    try {
      items = await this.dkg.queryRecentArtefacts({
        limit: RECENT_PAGE_SIZE + 1,
        offset,
        kind,
        communityId
      });
    } catch (error) {
      console.error(`queryRecentArtefacts failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    const hasNext = items.length > RECENT_PAGE_SIZE;
    items = items.slice(0, RECENT_PAGE_SIZE);
    if (!items.length) {
      const local = this.store.recentByType('conversation_artefact', 50, communityId)
        .filter((event) => event.payload?.publication_status !== 'working_memory')
        .map(artefactToLocalSummary)
        .filter((item) => !kind || item.kind === kind)
        .slice(offset, offset + RECENT_PAGE_SIZE);
      if (!local.length) {
        await this.renderMenu(message, safePage
          ? 'No more memory on this page.'
          : 'No artefacts yet. Once I observe high-value discussion, memory will appear here.', {
          reply_markup: recentKeyboard({ page: safePage, kind, hasNext: false })
        });
        return;
      }
      const lines = local.map((item, index) => {
        const display = kindDisplay(item.kind);
        return `${index + 1}. ${display.emoji} ${display.label}\n${item.title}\n📎 Local memory · confidence ${item.confidence}`;
      });
      await this.renderMenu(message, `🧠 Recent local memory · page ${safePage + 1}\nNot yet confirmed by DKG query.\n\n${lines.join('\n\n')}`, {
        reply_markup: recentKeyboard({ page: safePage, kind, hasNext: local.length === RECENT_PAGE_SIZE })
      });
      return;
    }
    const lines = items.map((item, index) => {
      const title = item.title || item.summary || item.eventId || 'artefact';
      const date = displayDate(item.created);
      const display = kindDisplay(item.kind);
      const source = [`📎 DKG @${this.config.contextGraph}`, date, item.confidence ? `confidence ${item.confidence}` : ''].filter(Boolean).join(' · ');
      return `${index + 1}. ${display.emoji} ${display.label}\n${title.slice(0, 160)}\n${source}`;
    });
    await this.renderMenu(message, `🧠 Community memory · page ${safePage + 1}\nGrounded in OriginTrail DKG\n\n${lines.join('\n\n')}`, {
      reply_markup: recentKeyboard({ page: safePage, kind, hasNext })
    });
  }

  async replyAsk(message, query = '') {
    if (!query) {
      await this.renderMenu(message, '🔍 Ask your community memory\n\nSend /ask followed by a topic or question.\n\nExample: /ask how does a Context Graph work?', {
        reply_markup: mainMenuKeyboard()
      });
      return;
    }
    const communityId = String(this.config.communityId || message.chat?.id || '');
    let hits = [];
    try {
      hits = await this.dkg.queryByText(query, {
        limit: 3,
        communityId
      });
    } catch (error) {
      console.error(`queryByText failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (!hits.length) {
      const local = this.store.recentByType('conversation_artefact', 50, communityId)
        .filter((event) => event.payload?.publication_status !== 'working_memory')
        .map(artefactToLocalSummary)
        .filter((item) => {
          const hay = `${item.title} ${item.summary} ${(item.topics || []).join(' ')}`.toLowerCase();
          return query.toLowerCase().split(/\s+/).some((token) => token.length > 2 && hay.includes(token));
        })
        .slice(0, 3);
      if (!local.length) {
        await this.sendMessage(message.chat.id, `No grounded memory found yet for: ${query}`);
        return;
      }
      const lines = local.map((item, index) => {
        const display = kindDisplay(item.kind);
        return `${index + 1}. ${display.emoji} ${display.label}\n${item.summary}\n📎 Local memory · confidence ${item.confidence}`;
      });
      await this.sendMessage(message.chat.id, `🔍 Local memory matches for “${query}”\n\n${lines.join('\n\n')}`);
      return;
    }
    const lines = hits.map((item, index) => {
      const answer = item.answer || item.summary || item.title || '';
      const evidence = item.sourceExcerpt || item.evidence?.find((entry) => !/^topic:/i.test(entry)) || item.question || '';
      const display = kindDisplay(item.kind);
      const source = [
        `📎 DKG @${this.config.contextGraph}`,
        item.provenance || 'published artefact',
        displayDate(item.created),
        item.confidence ? `confidence ${item.confidence}` : '',
        item.eventId ? `id ${item.eventId.slice(0, 12)}` : ''
      ].filter(Boolean).join(' · ');
      return `${index + 1}. ${display.emoji} ${display.label}\n${answer.slice(0, 260)}\n💬 Evidence: ${evidence.slice(0, 220)}\n${source}`;
    });
    await this.sendMessage(message.chat.id, `🔍 Grounded from DKG community memory for “${query}”\n\n${lines.join('\n\n')}`);
  }

  async replyTeach(message, input = '') {
    if (!isPrivateChat(message.chat)) {
      await this.renderMenu(message, '✍️ Add a reviewed community answer\n\nOpen a private chat with me and send:\n/teach question | answer\n\nGroup memory stays observation-only unless an admin publishes reviewed content.', {
        reply_markup: mainMenuKeyboard()
      });
      return;
    }

    const publish = /(?:^|\s)--publish\s*$/i.test(input);
    const content = input.replace(/(?:^|\s)--publish\s*$/i, '').trim();
    if (!content) {
      await this.renderMenu(message, [
        '✍️ Teach a reviewed community answer',
        'Use /teach question | answer',
        'This saves a private local draft. Configured bot admins may append --publish to share it with DKG memory.',
        'Example: /teach What is a Context Graph? | A named DKG space where agents share structured knowledge.'
      ].join('\n'), { reply_markup: mainMenuKeyboard() });
      return;
    }
    if (publish && !this.configuredAdmin(message.from)) {
      await this.sendMessage(message.chat.id, '🔒 DKG publishing needs a configured bot admin. Remove --publish to save a private draft.');
      return;
    }

    const separator = content.indexOf('|');
    const question = separator >= 0 ? content.slice(0, separator).trim() : '';
    const answer = separator >= 0 ? content.slice(separator + 1).trim() : '';
    if (separator < 0 || question.length < 8 || question.length > 500 || answer.length < 20 || answer.length > 1200) {
      await this.sendMessage(message.chat.id, 'Use /teach question | answer. Question: 8–500 characters. Answer: 20–1200 characters.');
      return;
    }

    const artefact = buildArtefactEvent({
      kind: 'qa',
      title: question,
      summary: `${question} → ${answer}`,
      question,
      answer,
      text: `${question} → ${answer}`,
      chat: message.chat,
      user: message.from,
      messageIds: [message.message_id],
      agentDid: this.config.agentDid,
      communityId: this.config.communityId,
      communityName: this.config.communityName,
      communityType: this.config.communityType || 'telegram_private',
      policyId: this.config.policyId,
      maxTextChars: this.config.artefactMaxTextChars,
      redact: this.config.artefactRedact !== false,
      testMode: this.config.testMode === true,
      provenance: 'user_teach',
      lifecycleStage: 'working_memory'
    });
    const dedupeKey = `artefact:${artefact.payload.text_fingerprint}`;
    const { inserted } = this.store.append(artefact, { dedupeKey });
    const stored = inserted
      ? artefact
      : this.store.recentByType('conversation_artefact', 100, artefact.payload.community_id)
        .find((event) => event.payload?.text_fingerprint === artefact.payload.text_fingerprint);
    if (!inserted && !publish) {
      await this.sendMessage(message.chat.id, '🧠 This answer is already in memory.');
      return;
    }
    if (inserted) this.store.incrementMetric('teach_drafts');

    if (!publish) {
      await this.sendMessage(message.chat.id, [
        '📝 Teaching saved as private draft',
        `${kindDisplay('qa').emoji} ${question.slice(0, 160)}`,
        '📎 Provenance: user_teach · local Working Memory',
        'Nothing was published to DKG.'
      ].join('\n'));
      return;
    }

    const sharedArtefact = {
      ...(stored || artefact),
      payload: {
        ...(stored || artefact).payload,
        lifecycle_stage: 'shared_memory',
        publication_status: 'shared_memory'
      }
    };
    const effectKey = `dkg:write:${sharedArtefact.id}`;
    try {
      const claim = this.store.beginEffect(effectKey, 'dkg_write', { eventId: sharedArtefact.id });
      if (claim.inProgress) {
        await this.sendMessage(message.chat.id, '⏳ This answer is already being published.');
        return;
      }
      if (!claim.completed) {
        const result = await this.dkg.writeArtefact(sharedArtefact);
        this.store.completeEffect(effectKey, {
          graph: result.graph,
          assertionName: result.assertionName,
          triplesWritten: result.triplesWritten
        });
      }
      if (!claim.completed) this.store.incrementMetric('teach_published');
      if (!claim.completed) this.store.recordContribution?.(message.chat.id, message.from, { helpful: true });
      await this.sendMessage(message.chat.id, [
        '✅ Reviewed answer published',
        `${kindDisplay('qa').emoji} ${question.slice(0, 160)}`,
        `📎 Provenance: user_teach · DKG @${this.config.contextGraph}`
      ].join('\n'));
    } catch (error) {
      this.store.failEffect(effectKey, error instanceof Error ? error.message : String(error));
      this.store.incrementMetric('teach_publish_failed');
      console.error(`Taught artefact publish failed for ${sharedArtefact.id}: ${error instanceof Error ? error.message : String(error)}`);
      await this.sendMessage(message.chat.id, '📝 Teaching kept as a local draft. DKG publish failed; retry later.');
    }
  }

  async handleCallbackQuery(query = {}) {
    const data = String(query.data || '');
    const chatId = query.message?.chat?.id;
    if (!chatId) return;
    const needsAdmin = data === 'menu:settings' || /^settings:/.test(data);
    if (needsAdmin && !await this.isChatAdmin(query.message.chat, query.from)) {
      await this.call('answerCallbackQuery', {
        callback_query_id: query.id,
        text: 'Community memory settings are for chat admins.',
        show_alert: true
      }).catch(() => {});
      return;
    }
    await this.call('answerCallbackQuery', { callback_query_id: query.id }).catch(() => {});
    if (data === 'menu:close') {
      try {
        await this.call('deleteMessage', { chat_id: chatId, message_id: query.message.message_id });
      } catch {
        await this.call('editMessageText', {
          chat_id: chatId,
          message_id: query.message.message_id,
          text: 'Menu closed.'
        }).catch(async () => {
          await this.call('editMessageReplyMarkup', {
            chat_id: chatId,
            message_id: query.message.message_id
          }).catch(() => {});
        });
      }
      return;
    }
    const fakeMessage = {
      chat: query.message.chat,
      from: query.from,
      message_id: query.message.message_id,
      editMessageId: query.message.message_id
    };
    if (data === 'menu:start') return this.replyStart(fakeMessage);
    if (data === 'menu:recent') return this.replyRecent(fakeMessage);
    if (data === 'menu:ask') return this.replyAsk(fakeMessage);
    if (data === 'menu:teach') return this.replyTeach(fakeMessage);
    if (data === 'menu:status') return this.replyStatus(fakeMessage);
    if (data === 'menu:help') return this.replyHelp(fakeMessage);
    if (data === 'menu:settings') return this.replySettings(fakeMessage);
    const observeSetting = data.match(/^settings:observe:(on|off)$/);
    const recapSetting = data.match(/^settings:recap:(off|daily|weekly)$/);
    if (observeSetting || recapSetting) {
      const update = observeSetting
        ? { observe: observeSetting[1] === 'on' }
        : { recap: recapSetting[1] };
      this.store.setChatSettings(chatId, update);
      return this.replySettings(fakeMessage);
    }
    const recent = data.match(/^recent:(all|qa|announcement|decision|timeline|note):(\d{1,3})$/);
    if (recent) return this.replyRecent(fakeMessage, {
      kind: recent[1] === 'all' ? '' : recent[1],
      page: Number(recent[2])
    });
  }

  async sendDueRecaps(now = new Date()) {
    const due = this.store.dueRecapChats?.(now) || [];
    for (const settings of due) {
      const claim = this.store.claimRecap?.(settings.chatId, now);
      if (!claim) continue;
      let items = [];
      try {
        items = await this.dkg.queryRecentArtefacts({
          limit: 20,
          communityId: claim.chatId,
          since: claim.since
        });
      } catch (error) {
        this.store.failRecap?.(claim, error instanceof Error ? error.message : String(error));
        console.error(`Recap query failed for chat ${claim.chatId}: ${error instanceof Error ? error.message : String(error)}`);
        continue;
      }
      const sinceMs = Date.parse(claim.since);
      if (Number.isFinite(sinceMs)) {
        items = items.filter((item) => {
          const createdMs = Date.parse(item.created || '');
          return Number.isFinite(createdMs) && createdMs > sinceMs;
        });
      }
      if (claim.topics.length) {
        const wanted = new Set(claim.topics);
        items = items.filter((item) => (item.topics || []).some((topic) => wanted.has(String(topic).toLowerCase())));
      }
      items = items.slice(0, 5);
      if (!items.length) {
        this.store.failRecap?.(claim, 'no_new_artefacts');
        continue;
      }
      const lines = items.map((item) => {
        const display = kindDisplay(item.kind);
        const title = item.title || item.summary || 'Community memory';
        return `${display.emoji} ${display.label} · ${title.slice(0, 180)}`;
      });
      try {
        await this.sendMessage(claim.chatId, [
          '🧠 Community memory recap',
          'Grounded in OriginTrail DKG',
          '',
          ...lines,
          '',
          `📎 DKG @${this.config.contextGraph} · admin-enabled ${claim.recap} recap`
        ].join('\n'));
        if (this.store.completeRecap?.(claim, now)) this.store.incrementMetric?.('recaps_sent');
      } catch (error) {
        this.store.failRecap?.(claim, error instanceof Error ? error.message : String(error));
        console.error(`Recap send failed for chat ${claim.chatId}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }

  async pollOnce({ signal } = {}) {
    let updates;
    try {
      updates = await this.call('getUpdates', {
        offset: this.offset,
        timeout: 25,
        allowed_updates: ['message', 'callback_query', 'my_chat_member']
      }, { signal });
      this.notePollingSuccess();
    } catch (error) {
      if (error && typeof error === 'object') error.telegramPollingFailure = true;
      throw error;
    }
    for (const update of updates) {
      if (signal?.aborted) break;
      const claim = this.store.claimUpdate?.(this.botKey, update) || 'claimed';
      if (claim === 'completed') {
        this.offset = Math.max(this.offset, update.update_id + 1);
        continue;
      }
      if (claim === 'processing') break;
      try {
        if (update.callback_query) await this.handleCallbackQuery(update.callback_query);
        else if (update.message) await this.handleMessage(update.message);
        const nextOffset = update.update_id + 1;
        this.store.completeUpdate?.(this.botKey, update.update_id, nextOffset);
        this.offset = nextOffset;
        this.store.incrementMetric?.('telegram_updates_completed');
      } catch (error) {
        this.store.failUpdate?.(this.botKey, update.update_id, error instanceof Error ? error.message : String(error));
        this.store.incrementMetric?.('telegram_updates_failed');
        throw error;
      }
    }
  }

  notePollingSuccess() {
    if (!this.pollingFailureCount) return;
    console.error(`Telegram getUpdates recovered after ${this.pollingFailureCount} consecutive failure(s)`);
    this.store.incrementMetric?.('telegram_poll_recoveries');
    this.pollingFailureCount = 0;
    this.lastPollingErrorLogAt = 0;
  }

  notePollingFailure(error) {
    this.pollingFailureCount += 1;
    const kind = pollingFailureKind(error);
    const exponential = Math.min(POLLING_BACKOFF_MAX_MS, POLLING_BACKOFF_BASE_MS * (2 ** Math.min(this.pollingFailureCount - 1, 10)));
    const delayMs = Math.min(POLLING_BACKOFF_MAX_MS, Math.round(exponential * (0.75 + Math.random() * 0.5)));
    const now = Date.now();
    const shouldLog = this.pollingFailureCount === 1 || now - this.lastPollingErrorLogAt >= POLLING_ERROR_LOG_INTERVAL_MS;
    if (shouldLog) {
      const message = error instanceof Error ? error.message : String(error);
      console.error(`Telegram getUpdates failed (kind=${kind}, consecutive=${this.pollingFailureCount}, retry_ms=${delayMs}): ${message}`);
      this.lastPollingErrorLogAt = now;
    }
    this.store.incrementMetric?.('telegram_poll_failures');
    return delayMs;
  }

  async dropPendingUpdates({ signal } = {}) {
    const persistedOffset = this.store.pollingOffset?.(this.botKey);
    if (persistedOffset !== null && persistedOffset !== undefined) {
      this.offset = persistedOffset;
      return;
    }
    if (this.config.dropPendingUpdatesOnStart === false) {
      this.offset = this.store.initializePollingOffset?.(this.botKey, this.offset) ?? this.offset;
      return;
    }
    const updates = await this.call('getUpdates', {
      offset: -1,
      limit: 1,
      timeout: 0,
      allowed_updates: ['message', 'callback_query', 'my_chat_member']
    }, { signal });
    if (updates.length) this.offset = updates[0].update_id + 1;
    this.offset = this.store.initializePollingOffset?.(this.botKey, this.offset) ?? this.offset;
  }

  async run({ signal } = {}) {
    if (!this.config.telegramToken) throw new Error('TELEGRAM_BOT_TOKEN is required');
    if (signal?.aborted) return;

    this.botUser = await this.call('getMe', {}, { signal });
    console.log(`TRACaPlot starting as @${this.botUser.username} (id=${this.botUser.id})`);

    try {
      await this.dkg.ensureContextGraph();
      console.log(`DKG context graph ready: ${this.config.contextGraph}`);
    } catch (error) {
      console.error(`DKG startup check failed; continuing with Telegram polling: ${error instanceof Error ? error.message : String(error)}`);
    }

    try {
      await this.configureTelegramProfile({ signal });
    } catch (error) {
      if (signal?.aborted) return;
      console.error(`Telegram profile setup failed: ${error instanceof Error ? error.message : String(error)}`);
    }

    try {
      await this.dropPendingUpdates({ signal });
    } catch (error) {
      if (signal?.aborted) return;
      console.error(`dropPendingUpdates failed: ${error instanceof Error ? error.message : String(error)}`);
    }

    console.log(`Silent polling active (offset=${this.offset}). Groups: observe-only unless commanded.`);
    while (!signal?.aborted) {
      try {
        await this.pollOnce({ signal });
        await this.sendDueRecaps();
      } catch (error) {
        if (signal?.aborted) break;
        if (error?.name === 'AbortError') break;
        const delayMs = error?.telegramPollingFailure ? this.notePollingFailure(error) : 3000;
        if (!error?.telegramPollingFailure) console.error(error instanceof Error ? error.message : String(error));
        try {
          await abortableSleep(delayMs, signal);
        } catch {
          break;
        }
      }
    }
  }

  async configureTelegramProfile({ signal } = {}) {
    const commandScopes = [
      { scope: null, commands: TELEGRAM_COMMANDS },
      { scope: { type: 'all_group_chats' }, commands: TELEGRAM_COMMANDS },
      { scope: { type: 'all_private_chats' }, commands: TELEGRAM_PRIVATE_COMMANDS },
      { scope: { type: 'all_chat_administrators' }, commands: TELEGRAM_ADMIN_COMMANDS }
    ];
    for (const { scope, commands } of commandScopes) {
      if (signal?.aborted) return;
      const payload = scope ? { scope } : {};
      await this.call('setMyCommands', { ...payload, commands }, { signal });
    }
    if (signal?.aborted) return;
    await this.call('setMyName', { name: TELEGRAM_BOT_NAME }, { signal });
    await this.call('setMyShortDescription', { short_description: TELEGRAM_SHORT_DESCRIPTION }, { signal });
    await this.call('setMyDescription', { description: TELEGRAM_DESCRIPTION }, { signal });
  }
}
