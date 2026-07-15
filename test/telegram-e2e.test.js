import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventStore } from '../src/store.js';
import {
  TELEGRAM_ADMIN_COMMANDS,
  TELEGRAM_BOT_NAME,
  TELEGRAM_COMMANDS,
  TELEGRAM_DESCRIPTION,
  TELEGRAM_PRIVATE_COMMANDS,
  TELEGRAM_SHORT_DESCRIPTION,
  TracaplotBot
} from '../src/telegram.js';

function makeStore() {
  const dir = mkdtempSync(join(tmpdir(), 'tracaplot-e2e-'));
  return { dir, store: new EventStore(join(dir, 'events.sqlite')) };
}

test('group observe extracts and publishes silently, then explicit ask returns DKG provenance', async () => {
  const { dir, store } = makeStore();
  const published = [];
  const sent = [];
  const askQueries = [];
  const config = {
    telegramToken: 'test-token',
    botUsername: 'TRACaPlot_bot',
    silentByDefault: true,
    observeGroups: true,
    artefactMinConfidence: 50,
    artefactMaxTextChars: 700,
    artefactRedact: true,
    contextGraph: 'tracaplot',
    agentDid: 'did:dkg:agent:tracaplot'
  };
  const dkg = {
    async writeArtefact(event) {
      published.push(event);
      return { graph: 'did:dkg:context-graph:tracaplot/_shared_memory', assertionName: `test-${event.id}`, triplesWritten: 10 };
    },
    async queryByText(query, options) {
      askQueries.push({ query, options });
      const event = published.find((item) => item.payload.answer);
      return event ? [{
        eventId: event.id,
        kind: event.payload.artefact_kind,
        summary: event.payload.summary,
        question: event.payload.question,
        answer: event.payload.answer,
        sourceExcerpt: event.payload.source_message_text_excerpt,
        provenance: event.payload.provenance,
        created: event.timestamp,
        evidence: [event.payload.summary]
      }] : [];
    }
  };
  const bot = new TracaplotBot({ config, dkg, store });
  bot.sendMessage = async (chatId, text, extra = {}) => {
    sent.push({ chatId, text, extra });
  };
  const chat = { id: -9001, title: 'OriginTrail test', type: 'supergroup' };
  const question = {
    message_id: 100,
    chat,
    from: { id: 1, username: 'alice' },
    text: 'How does DKG Shared Working Memory preserve community knowledge?'
  };
  const answer = {
    message_id: 101,
    chat,
    from: { id: 2, username: 'bob' },
    text: 'It publishes sealed Knowledge Asset triples into the shared Context Graph for later grounded queries.',
    reply_to_message: question
  };

  try {
    await bot.handleMessage(question);
    assert.equal(published.length, 0, 'question-only Q&A must wait for an answer');
    await bot.handleMessage(answer);
    assert.equal(published.length, 1);
    assert.ok(published[0].payload.answer);
    assert.equal(sent.length, 0, 'observed group traffic must remain silent');

    await bot.handleMessage({
      message_id: 102,
      chat,
      from: { id: 3, username: 'carol' },
      text: '/ask@TRACaPlot_bot shared memory'
    });
    assert.equal(sent.length, 1);
    assert.match(sent[0].text, /Grounded from DKG community memory/);
    assert.match(sent[0].text, /Evidence:/);
    assert.match(sent[0].text, /📎 DKG @tracaplot · telegram_observation/);
    assert.deepEqual(askQueries, [{ query: 'shared memory', options: { limit: 3, communityId: '-9001' } }]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('recent callback paginates with kind filters and remains explicit', async () => {
  const { dir, store } = makeStore();
  const sent = [];
  const callbackCalls = [];
  const bot = new TracaplotBot({
    config: { telegramToken: 'test-token', contextGraph: 'tracaplot', silentByDefault: true },
    store,
    dkg: {
      async queryRecentArtefacts(options) {
        assert.deepEqual(options, { limit: 6, offset: 5, kind: 'decision', communityId: '-10' });
        return Array.from({ length: 6 }, (_, index) => ({
          eventId: `d-${index}`,
          kind: 'decision',
          title: `Decision ${index}`,
          created: `2026-07-${String(14 - index).padStart(2, '0')}T00:00:00.000Z`
        }));
      }
    }
  });
  bot.call = async (method, payload) => callbackCalls.push({ method, payload });
  bot.sendMessage = async (chatId, text, extra = {}) => sent.push({ chatId, text, extra });

  try {
    await bot.handleCallbackQuery({
      id: 'callback-1',
      data: 'recent:decision:1',
      from: { id: 9 },
      message: { message_id: 50, chat: { id: -10, type: 'supergroup' } }
    });
    assert.equal(callbackCalls[0].method, 'answerCallbackQuery');
    assert.equal(sent.length, 0, 'callback navigation must edit instead of sending');
    const edit = callbackCalls.find((call) => call.method === 'editMessageText');
    assert.equal(edit.payload.message_id, 50);
    assert.match(edit.payload.text, /page 2/);
    assert.match(edit.payload.text, /🤝 Community decision/);
    assert.match(edit.payload.text, /Grounded in OriginTrail DKG/);
    const buttons = edit.payload.reply_markup.inline_keyboard.flat();
    assert.ok(buttons.some((button) => button.callback_data === 'recent:decision:0'));
    assert.ok(buttons.some((button) => button.callback_data === 'recent:decision:2'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('settings persist only for admins and observation remains silent when disabled', async () => {
  const { dir, store } = makeStore();
  const sent = [];
  const apiCalls = [];
  const bot = new TracaplotBot({
    config: {
      telegramToken: 'test-token',
      botUsername: 'TRACaPlot_bot',
      contextGraph: 'tracaplot',
      silentByDefault: true,
      observeGroups: true,
      adminIds: new Set()
    },
    store,
    dkg: { async writeArtefact() { throw new Error('observation should be disabled'); } }
  });
  bot.call = async (method, payload) => {
    apiCalls.push({ method, payload });
    if (method === 'getChatMember') return { status: payload.user_id === 7 ? 'administrator' : 'member' };
    return true;
  };
  bot.sendMessage = async (chatId, text, extra = {}) => sent.push({ chatId, text, extra });
  const chat = { id: -88, type: 'supergroup' };

  try {
    await bot.handleMessage({ chat, from: { id: 8 }, message_id: 1, text: '/settings@TRACaPlot_bot' });
    assert.match(sent.at(-1).text, /for chat admins/);
    assert.equal(store.getChatSettings(chat.id).observe, true);

    await bot.handleCallbackQuery({
      id: 'settings-1',
      data: 'settings:observe:off',
      from: { id: 7 },
      message: { message_id: 2, chat }
    });
    assert.equal(store.getChatSettings(chat.id).observe, false);
    const settingsEdit = apiCalls.find((call) => call.method === 'editMessageText');
    assert.match(settingsEdit.payload.text, /Observation: off/);
    assert.ok(apiCalls.some((call) => call.method === 'getChatMember' && call.payload.user_id === 7));
    const rememberedBefore = store.recentMessages(chat.id).length;
    const sentBefore = sent.length;

    await bot.handleMessage({
      chat,
      from: { id: 10 },
      message_id: 3,
      text: 'Official announcement: OriginTrail DKG ships useful community memory today.'
    });
    assert.equal(store.recentMessages(chat.id).length, rememberedBefore);
    assert.equal(sent.length, sentBefore, 'non-command group traffic stays silent');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('recaps ignore stale memory, then send new topic-filtered memory once', async () => {
  const { dir, store } = makeStore();
  const sent = [];
  const queries = [];
  const bot = new TracaplotBot({
    config: { telegramToken: 'test-token', contextGraph: 'tracaplot', silentByDefault: true },
    store,
    dkg: {
      async queryRecentArtefacts(options) {
        queries.push(options);
        const expectedSince = queries.length < 3 ? enabledAt.toISOString() : dueAt.toISOString();
        assert.deepEqual(options, {
          limit: 20,
          communityId: '-99',
          since: expectedSince
        });
        if (queries.length === 1) {
          return [{ kind: 'qa', title: 'Old DKG answer', topics: ['dkg'], created: '2026-06-01T00:00:00.000Z' }];
        }
        return [
          { kind: 'qa', title: 'New DKG answer', topics: ['dkg'], created: '2026-07-01T12:00:00.000Z' },
          { kind: 'announcement', title: 'Unrelated signal', topics: ['other'], created: '2026-07-01T18:00:00.000Z' }
        ];
      }
    }
  });
  bot.sendMessage = async (chatId, text) => sent.push({ chatId, text });
  const enabledAt = new Date('2026-07-01T00:00:00.000Z');
  const dueAt = new Date('2026-07-02T00:00:00.000Z');

  try {
    await bot.sendDueRecaps(dueAt);
    assert.equal(queries.length, 0, 'default-off chats must not query or post');

    store.setChatSettings(-99, { recap: 'daily', topics: ['dkg'] }, enabledAt);
    await bot.sendDueRecaps(dueAt);
    assert.equal(sent.length, 0, 'memory older than successful boundary must not send');
    assert.equal(store.getChatSettings(-99).recap_last_at, enabledAt.toISOString());
    await bot.sendDueRecaps(dueAt);
    await bot.sendDueRecaps(dueAt);
    assert.equal(queries.length, 2);
    assert.equal(sent.length, 1);
    assert.match(sent[0].text, /Grounded in OriginTrail DKG/);
    assert.match(sent[0].text, /New DKG answer/);
    assert.doesNotMatch(sent[0].text, /Old DKG answer/);
    assert.doesNotMatch(sent[0].text, /Unrelated signal/);
    assert.equal(store.metrics().recaps_sent, 1);
    assert.equal(store.getChatSettings(-99).recap_last_at, dueAt.toISOString());
    await bot.sendDueRecaps(new Date('2026-07-03T00:00:00.000Z'));
    assert.equal(queries.length, 3);
    assert.equal(sent.length, 1, 'unchanged memory must not resend in a later interval');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('recap query and send failures remain retryable', async () => {
  const { dir, store } = makeStore();
  const enabledAt = new Date('2026-07-01T00:00:00.000Z');
  const dueAt = new Date('2026-07-02T00:00:00.000Z');
  let queryAttempts = 0;
  let sendAttempts = 0;
  const bot = new TracaplotBot({
    config: { telegramToken: 'test-token', contextGraph: 'tracaplot', silentByDefault: true },
    store,
    dkg: {
      async queryRecentArtefacts() {
        queryAttempts += 1;
        if (queryAttempts === 1) throw new Error('temporary DKG failure');
        return [{ kind: 'qa', title: 'Fresh answer', topics: [], created: '2026-07-01T12:00:00.000Z' }];
      }
    }
  });
  bot.sendMessage = async () => {
    sendAttempts += 1;
    if (sendAttempts === 1) throw new Error('temporary Telegram failure');
  };

  try {
    store.setChatSettings(-101, { recap: 'daily' }, enabledAt);
    await bot.sendDueRecaps(dueAt);
    assert.equal(store.getChatSettings(-101).recap_last_at, enabledAt.toISOString());
    await bot.sendDueRecaps(dueAt);
    assert.equal(store.getChatSettings(-101).recap_last_at, enabledAt.toISOString());
    await bot.sendDueRecaps(dueAt);
    assert.equal(queryAttempts, 3);
    assert.equal(sendAttempts, 2);
    assert.equal(store.getChatSettings(-101).recap_last_at, dueAt.toISOString());
    assert.equal(store.metrics().recaps_sent, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('concurrent recap workers share one lease and cannot double-send', async () => {
  const { dir, store } = makeStore();
  const enabledAt = new Date('2026-07-01T00:00:00.000Z');
  const dueAt = new Date('2026-07-02T00:00:00.000Z');
  let queries = 0;
  let sends = 0;
  const dkg = {
    async queryRecentArtefacts() {
      queries += 1;
      await new Promise((resolve) => setTimeout(resolve, 5));
      return [{ kind: 'decision', title: 'One agreement', topics: [], created: '2026-07-01T12:00:00.000Z' }];
    }
  };
  const config = { telegramToken: 'test-token', contextGraph: 'tracaplot', silentByDefault: true };
  const first = new TracaplotBot({ config, store, dkg });
  const second = new TracaplotBot({ config, store, dkg });
  first.sendMessage = second.sendMessage = async () => { sends += 1; };

  try {
    store.setChatSettings(-102, { recap: 'daily' }, enabledAt);
    await Promise.all([first.sendDueRecaps(dueAt), second.sendDueRecaps(dueAt)]);
    assert.equal(queries, 1);
    assert.equal(sends, 1);
    assert.equal(store.metrics().recaps_sent, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('group status reports trust from current community only', async () => {
  const { dir, store } = makeStore();
  const sent = [];
  const bot = new TracaplotBot({
    config: { telegramToken: 'test-token', contextGraph: 'tracaplot', silentByDefault: true },
    store,
    dkg: { async runtimeStatus() { return { ok: true }; } }
  });
  bot.call = async (method, payload) => {
    if (method === 'getChatMember') return { status: payload.user_id === 7 ? 'administrator' : 'member' };
    return true;
  };
  bot.sendMessage = async (chatId, text) => sent.push({ chatId, text });

  try {
    store.recordContribution(-100, { id: 7 });
    store.recordContribution(-200, { id: 7 }, { helpful: true });
    await bot.replyStatus({ chat: { id: -100, type: 'supergroup' }, from: { id: 7 } });
    await bot.replyStatus({ chat: { id: -200, type: 'supergroup' }, from: { id: 7 } });
    await bot.replyStatus({ chat: { id: 7, type: 'private' }, from: { id: 7 } });
    assert.match(sent[0].text, /Your memory help: 1 points from 1 accepted contribution/);
    assert.doesNotMatch(sent[0].text, /3 points from 2 accepted contribution/);
    assert.match(sent[1].text, /Your memory help: 2 points from 1 accepted contribution/);
    assert.match(sent[2].text, /Your memory help: 3 points from 2 accepted contribution/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('accepted Q&A contribution gains light local trust points', async () => {
  const { dir, store } = makeStore();
  const bot = new TracaplotBot({
    config: {
      telegramToken: 'test-token',
      contextGraph: 'tracaplot',
      silentByDefault: true,
      observeGroups: true,
      artefactMinConfidence: 50,
      artefactMaxTextChars: 700,
      artefactRedact: true
    },
    store,
    dkg: {
      async writeArtefact(event) {
        return { graph: 'shared', assertionName: event.id, triplesWritten: 1 };
      }
    }
  });
  const chat = { id: -77, type: 'supergroup' };
  const question = { message_id: 10, chat, from: { id: 1 }, text: 'How does OriginTrail DKG preserve useful community knowledge?' };
  const answer = {
    message_id: 11,
    chat,
    from: { id: 2, username: 'helper' },
    text: 'It stores structured Knowledge Asset triples in a shared Context Graph for grounded later queries.',
    reply_to_message: question
  };

  try {
    await bot.handleMessage(question);
    await bot.handleMessage(answer);
    assert.deepEqual(store.trustScore(chat.id, 2), {
      points: 2,
      contributions: 1,
      helpfulReplies: 1
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('teach keeps user submissions private until configured admin publishes', async () => {
  const { dir, store } = makeStore();
  const sent = [];
  const published = [];
  const config = {
    telegramToken: 'test-token',
    botUsername: 'TRACaPlot_bot',
    contextGraph: 'tracaplot',
    communityId: 'origintrail-community',
    communityName: 'OriginTrail community',
    communityType: 'telegram_group',
    silentByDefault: true,
    adminIds: new Set(['7']),
    artefactMaxTextChars: 700,
    artefactRedact: true,
    agentDid: 'did:dkg:agent:tracaplot'
  };
  const bot = new TracaplotBot({
    config,
    store,
    dkg: {
      async writeArtefact(event) {
        published.push(event);
        return { graph: 'shared', assertionName: event.id, triplesWritten: 5 };
      },
      async queryRecentArtefacts() { return []; },
      async queryByText() { return []; }
    }
  });
  bot.sendMessage = async (chatId, text, extra = {}) => sent.push({ chatId, text, extra });
  const privateChat = { id: 7, type: 'private' };
  const teaching = 'What does Shared Working Memory preserve? | It preserves reviewed community knowledge for grounded reuse by people and agents.';

  try {
    await bot.handleMessage({ chat: privateChat, from: { id: 7 }, message_id: 1, text: `/teach ${teaching}` });
    assert.equal(published.length, 0);
    const drafts = store.recentByType('conversation_artefact', 10, 'origintrail-community');
    assert.equal(drafts.length, 1);
    assert.equal(drafts[0].payload.provenance, 'user_teach');
    assert.equal(drafts[0].payload.publication_status, 'working_memory');
    assert.match(sent.at(-1).text, /private draft/);
    assert.match(sent.at(-1).text, /Nothing was published to DKG/);

    await bot.handleMessage({ chat: privateChat, from: { id: 7 }, message_id: 2, text: '/recent' });
    assert.match(sent.at(-1).text, /No artefacts yet/);
    await bot.handleMessage({ chat: privateChat, from: { id: 7 }, message_id: 3, text: '/ask Shared Working Memory' });
    assert.match(sent.at(-1).text, /No grounded memory found/);

    await bot.handleMessage({ chat: privateChat, from: { id: 7 }, message_id: 4, text: `/teach ${teaching} --publish` });
    assert.equal(published.length, 1);
    assert.equal(published[0].id, drafts[0].id);
    assert.equal(published[0].payload.lifecycle_stage, 'shared_memory');
    assert.equal(published[0].payload.publication_status, 'shared_memory');
    assert.equal(store.recentByType('conversation_artefact', 10, 'origintrail-community')[0].payload.publication_status, 'working_memory');
    assert.match(sent.at(-1).text, /Reviewed answer published/);
    assert.equal(store.metrics().teach_drafts, 1);
    assert.equal(store.metrics().teach_published, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('teach publish needs configured admin and group command stays controlled', async () => {
  const { dir, store } = makeStore();
  const sent = [];
  let writes = 0;
  const bot = new TracaplotBot({
    config: {
      telegramToken: 'test-token',
      botUsername: 'TRACaPlot_bot',
      contextGraph: 'tracaplot',
      silentByDefault: true,
      adminIds: new Set(),
      artefactMaxTextChars: 700,
      artefactRedact: true
    },
    store,
    dkg: { async writeArtefact() { writes += 1; } }
  });
  bot.sendMessage = async (chatId, text) => sent.push({ chatId, text });
  const teaching = 'What is a Context Graph? | It is a named DKG space for structured knowledge shared by agents.';

  try {
    await bot.handleMessage({
      chat: { id: -9, type: 'supergroup' },
      from: { id: 8 },
      message_id: 1,
      text: `/teach@TRACaPlot_bot ${teaching}`
    });
    assert.match(sent.at(-1).text, /Open a private chat/);
    assert.equal(store.recentByType('conversation_artefact').length, 0);

    await bot.handleMessage({
      chat: { id: 8, type: 'private' },
      from: { id: 8 },
      message_id: 2,
      text: `/teach ${teaching} --publish`
    });
    assert.match(sent.at(-1).text, /needs a configured bot admin/);
    assert.equal(store.recentByType('conversation_artefact').length, 0);
    assert.equal(writes, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('/start for another bot username stays silent', async () => {
  const { dir, store } = makeStore();
  const sent = [];
  const bot = new TracaplotBot({
    config: {
      telegramToken: 'test-token',
      botUsername: 'TRACaPlot_bot',
      contextGraph: 'tracaplot',
      silentByDefault: true,
      artefactMaxTextChars: 700,
      artefactRedact: true
    },
    store,
    dkg: { async writeArtefact() {} }
  });
  bot.sendMessage = async (chatId, text) => sent.push({ chatId, text });

  try {
    await bot.handleMessage({
      chat: { id: -9, type: 'supergroup' },
      from: { id: 8 },
      message_id: 1,
      text: '/start@tracethembot'
    });
    assert.equal(sent.length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('menu callbacks edit one message and close deletes it with markup fallback', async () => {
  const { dir, store } = makeStore();
  const calls = [];
  const bot = new TracaplotBot({
    config: { telegramToken: 'test-token', contextGraph: 'tracaplot', silentByDefault: true },
    store,
    dkg: {}
  });
  bot.call = async (method, payload) => {
    calls.push({ method, payload });
    if (method === 'deleteMessage') throw new Error('message cannot be deleted');
    return true;
  };
  const callback = {
    from: { id: 7 },
    message: { message_id: 55, chat: { id: 7, type: 'private' } }
  };

  try {
    await bot.handleCallbackQuery({ ...callback, id: 'start', data: 'menu:start' });
    assert.deepEqual(calls.map((call) => call.method), ['answerCallbackQuery', 'editMessageText']);
    assert.equal(calls[1].payload.message_id, 55);
    assert.match(calls[1].payload.text, /Telegram community assistant/);
    assert.ok(calls[1].payload.reply_markup.inline_keyboard.flat().some((button) => button.callback_data === 'menu:close'));

    calls.length = 0;
    await bot.handleCallbackQuery({ ...callback, id: 'close', data: 'menu:close' });
    assert.deepEqual(calls.map((call) => call.method), ['answerCallbackQuery', 'deleteMessage', 'editMessageText']);
    assert.equal(calls[2].payload.text, 'Menu closed.');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('non-admin settings callback uses alert without posting into chat', async () => {
  const { dir, store } = makeStore();
  const calls = [];
  const bot = new TracaplotBot({
    config: { telegramToken: 'test-token', contextGraph: 'tracaplot', adminIds: new Set() },
    store,
    dkg: {}
  });
  bot.call = async (method, payload) => {
    calls.push({ method, payload });
    if (method === 'getChatMember') return { status: 'member' };
    return true;
  };

  try {
    await bot.handleCallbackQuery({
      id: 'settings-denied',
      data: 'menu:settings',
      from: { id: 9 },
      message: { message_id: 2, chat: { id: -9, type: 'supergroup' } }
    });
    assert.deepEqual(calls.map((call) => call.method), ['getChatMember', 'answerCallbackQuery']);
    assert.equal(calls[1].payload.show_alert, true);
    assert.match(calls[1].payload.text, /chat admins/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Telegram profile uses scoped command lists and community assistant metadata', async () => {
  const { dir, store } = makeStore();
  const calls = [];
  const bot = new TracaplotBot({
    config: { telegramToken: 'test-token', contextGraph: 'tracaplot' },
    store,
    dkg: {}
  });
  bot.call = async (method, payload) => {
    calls.push({ method, payload });
    return true;
  };

  try {
    await bot.configureTelegramProfile();
    assert.equal(calls.some((call) => call.method === 'deleteMyCommands'), false);
    const commandCalls = calls.filter((call) => call.method === 'setMyCommands');
    assert.equal(commandCalls.length, 4);
    assert.deepEqual(commandCalls[0].payload, { commands: TELEGRAM_COMMANDS });
    assert.deepEqual(commandCalls[1].payload, { scope: { type: 'all_group_chats' }, commands: TELEGRAM_COMMANDS });
    assert.deepEqual(commandCalls[2].payload, { scope: { type: 'all_private_chats' }, commands: TELEGRAM_PRIVATE_COMMANDS });
    assert.deepEqual(commandCalls[3].payload, { scope: { type: 'all_chat_administrators' }, commands: TELEGRAM_ADMIN_COMMANDS });
    assert.deepEqual(calls.at(-3), { method: 'setMyName', payload: { name: TELEGRAM_BOT_NAME } });
    assert.deepEqual(calls.at(-2), { method: 'setMyShortDescription', payload: { short_description: TELEGRAM_SHORT_DESCRIPTION } });
    assert.deepEqual(calls.at(-1), { method: 'setMyDescription', payload: { description: TELEGRAM_DESCRIPTION } });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('callback render falls back to a new message when original cannot be edited', async () => {
  const { dir, store } = makeStore();
  const calls = [];
  const bot = new TracaplotBot({
    config: { telegramToken: 'test-token', contextGraph: 'tracaplot' },
    store,
    dkg: {}
  });
  bot.call = async (method, payload) => {
    calls.push({ method, payload });
    if (method === 'editMessageText') throw new Error("Telegram editMessageText failed: message can't be edited");
    return true;
  };

  try {
    await bot.handleCallbackQuery({
      id: 'stale-menu',
      data: 'menu:start',
      from: { id: 7 },
      message: { message_id: 55, chat: { id: 7, type: 'private' } }
    });
    assert.deepEqual(calls.map((call) => call.method), ['answerCallbackQuery', 'editMessageText', 'sendMessage']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('public status hides internal diagnostics while admins can inspect them', async () => {
  const { dir, store } = makeStore();
  const sent = [];
  const bot = new TracaplotBot({
    config: {
      telegramToken: 'test-token',
      contextGraph: 'tracaplot',
      dkgNodeUrl: 'http://127.0.0.1:9200',
      adminIds: new Set(['7'])
    },
    store,
    dkg: { async runtimeStatus() { return { ok: false, error: 'private adapter detail' }; } }
  });
  bot.sendMessage = async (chatId, text) => sent.push({ chatId, text });

  try {
    await bot.replyStatus({ chat: { id: 8, type: 'private' }, from: { id: 8 } });
    assert.doesNotMatch(sent[0].text, /127\.0\.0\.1|private adapter detail|Poll offset|Observed chats|Metrics:/);
    await bot.replyStatus({ chat: { id: 7, type: 'private' }, from: { id: 7 } });
    assert.match(sent[1].text, /127\.0\.0\.1|private adapter detail/);
    assert.match(sent[1].text, /Poll offset|Observed chats|Metrics:/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
