import { createHash, randomUUID } from 'node:crypto';

export const ARTEFACT_KINDS = Object.freeze([
  'qa',
  'announcement',
  'decision',
  'timeline',
  'note'
]);

const QUESTION_RE = /(?:\?|^(?:what|why|how|when|where|who|which|can|does|do|is|are|will|should|could)\b)/i;
const ANNOUNCEMENT_RE = /\b(?:announcement|announcing|we(?:'re| are) (?:launching|shipping|releasing)|official|please note|fyi|heads up|important)\b/i;
const DECISION_RE = /\b(?:decided|decision|we will|we'll|consensus|agreed|approved|rejected|vote passed|final call)\b/i;
const TIMELINE_RE = /\b(?:roadmap|timeline|schedule|deadline|milestone|eta|by (?:monday|tuesday|wednesday|thursday|friday|saturday|sunday|q[1-4]|\d{1,2}[\/-]\d{1,2})|next week|next month)\b/i;
const ORIGINTRACE_TOPIC_RE = /\b(?:origintrail|dkg|knowledge asset|context graph|trac|neuroweb|paranet|ual|mcp)\b/i;

function clip(text = '', max = 700) {
  const cleaned = String(text || '').replace(/\s+/g, ' ').trim();
  if (cleaned.length <= max) return cleaned;
  return `${cleaned.slice(0, max - 1).trim()}…`;
}

function fingerprint(parts = []) {
  return createHash('sha256').update(parts.filter(Boolean).join('|')).digest('hex').slice(0, 24);
}

function looksLikeNoise(text = '') {
  const t = String(text || '').trim();
  if (!t) return true;
  if (t.length < 12) return true;
  if (/^\/\w+/.test(t)) return true;
  if (/^(ok|lol|lmao|nice|cool|thanks|thx|gm|gn|yes|no|yep|nope|👍|🔥|😂)+$/i.test(t)) return true;
  return false;
}

function looksSubstantive(text = '') {
  const t = String(text || '').trim();
  const words = t.match(/[\p{L}\p{N}][\p{L}\p{N}'_-]*/gu) || [];
  return words.length >= 5 && (t.length >= 35 || ORIGINTRACE_TOPIC_RE.test(t));
}

function scoreArtefact({ kind, text, topics = [], hasAnswer = false }) {
  let score = 40;
  if (kind === 'qa' && hasAnswer) score += 25;
  if (kind === 'qa' && !hasAnswer) score += 5;
  if (kind === 'announcement') score += 20;
  if (kind === 'decision') score += 22;
  if (kind === 'timeline') score += 18;
  if (kind === 'note') score += 5;
  if (ORIGINTRACE_TOPIC_RE.test(text)) score += 15;
  if (topics.length) score += Math.min(10, topics.length * 5);
  if (text.length > 80) score += 5;
  if (text.length > 200) score += 5;
  return Math.max(0, Math.min(100, score));
}

function extractTopics(text = '') {
  const topics = [];
  if (/\bdkg\b/i.test(text)) topics.push('dkg');
  if (/\borigintrail\b/i.test(text)) topics.push('origintrail');
  if (/\bknowledge asset\b/i.test(text)) topics.push('knowledge-asset');
  if (/\bcontext graph\b/i.test(text)) topics.push('context-graph');
  if (/\bmcp\b/i.test(text)) topics.push('mcp');
  if (/\bparanet\b/i.test(text)) topics.push('paranet');
  if (/\bneuroweb\b/i.test(text)) topics.push('neuroweb');
  if (/\btelegram\b/i.test(text)) topics.push('telegram');
  return [...new Set(topics)];
}

function classifyKind(text = '') {
  if (DECISION_RE.test(text)) return 'decision';
  if (ANNOUNCEMENT_RE.test(text)) return 'announcement';
  if (TIMELINE_RE.test(text)) return 'timeline';
  if (QUESTION_RE.test(text)) return 'qa';
  if (ORIGINTRACE_TOPIC_RE.test(text) && text.length >= 40) return 'note';
  return null;
}

function resolveReplyThread(message, recent = []) {
  const byId = new Map(recent.map((row) => [Number(row.message_id), row]));
  const embeddedParent = message.reply_to_message;
  const parentId = embeddedParent?.message_id ?? message.reply_to_message_id;
  const storedParent = byId.get(Number(parentId));
  const parent = embeddedParent ? { ...storedParent, ...embeddedParent } : storedParent;
  if (!parent) return null;

  const parentText = String(parent.text || parent.caption || '').trim();
  if (QUESTION_RE.test(parentText)) {
    return {
      question: parentText,
      priorAnswers: [],
      messageIds: [parent.message_id]
    };
  }

  const grandparentId = parent.reply_to_message?.message_id ?? parent.reply_to_message_id;
  const storedGrandparent = byId.get(Number(grandparentId));
  const grandparent = parent.reply_to_message
    ? { ...storedGrandparent, ...parent.reply_to_message }
    : storedGrandparent;
  const grandparentText = String(grandparent?.text || grandparent?.caption || '').trim();
  if (!grandparent || !QUESTION_RE.test(grandparentText)) return null;

  return {
    question: grandparentText,
    priorAnswers: parentText ? [parentText] : [],
    messageIds: [grandparent.message_id, parent.message_id]
  };
}

/**
 * Build a normalized Conversation Artefact event for local WM / DKG SWM.
 */
export function buildArtefactEvent({
  id = randomUUID(),
  kind,
  title = '',
  summary = '',
  question = '',
  answer = '',
  text = '',
  chat = {},
  user = {},
  messageIds = [],
  replyToMessageId = null,
  confidence,
  topics = [],
  provenance = 'telegram_observation',
  lifecycleStage = 'shared_memory',
  agentDid = 'did:dkg:agent:tracaplot',
  communityId = '',
  communityName = '',
  communityType = 'telegram_group',
  policyId = 'default',
  maxTextChars = 700,
  redact = true,
  testMode = false
} = {}) {
  if (!ARTEFACT_KINDS.includes(kind)) {
    throw new Error(`Unsupported artefact kind: ${kind}`);
  }
  const rawSourceText = text || summary || [question, answer].filter(Boolean).join(' → ');
  const sourceText = clip(rawSourceText, maxTextChars);
  const derivedTopics = topics.length ? topics : extractTopics(sourceText);
  const conf = Number.isFinite(confidence)
    ? confidence
    : scoreArtefact({ kind, text: sourceText, topics: derivedTopics, hasAnswer: Boolean(answer) });
  const protect = (value = '') => redact ? redactPii(value) : value;

  const payload = {
    artefact_kind: kind,
    title: clip(protect(title || defaultTitle(kind, rawSourceText)), 160),
    summary: clip(protect(summary || rawSourceText), maxTextChars),
    question: clip(protect(question), maxTextChars),
    answer: clip(protect(answer), maxTextChars),
    topics: derivedTopics,
    confidence: conf,
    local_confidence: conf,
    lifecycle_stage: lifecycleStage,
    publication_status: lifecycleStage === 'working_memory' ? 'working_memory' : 'shared_memory',
    message_ids: messageIds.filter((idValue) => idValue !== null && idValue !== undefined).map(String),
    reply_to_message_id: replyToMessageId ? String(replyToMessageId) : '',
    community_id: String(communityId || chat.id || ''),
    community_name: String(communityName || chat.title || ''),
    community_type: String(communityType || chat.type || 'telegram_group'),
    policy_id: policyId,
    provenance,
    source_message_text_excerpt: clip(protect(rawSourceText), maxTextChars),
    redaction_enabled: Boolean(redact),
    text_fingerprint: fingerprint([kind, sourceText, chat.id]),
    test_mode: Boolean(testMode)
  };

  return {
    id,
    event_type: 'conversation_artefact',
    timestamp: new Date().toISOString(),
    agentDid,
    chat: {
      id: chat.id ? String(chat.id) : '',
      title: chat.title || '',
      type: chat.type || ''
    },
    user: {
      id: user.id ? String(user.id) : '',
      username: user.username || '',
      first_name: user.first_name || ''
    },
    payload
  };
}

function defaultTitle(kind, text) {
  const short = clip(text, 80).replace(/^(?:Q&A|Announcement|Decision|Timeline|Note):\s*/i, '');
  switch (kind) {
    case 'qa': return `Q&A: ${short}`;
    case 'announcement': return `Announcement: ${short}`;
    case 'decision': return `Decision: ${short}`;
    case 'timeline': return `Timeline: ${short}`;
    default: return `Note: ${short}`;
  }
}

function redactPii(text = '') {
  return String(text)
    .replace(/\b0x[a-fA-F0-9]{40}\b/g, '0x[wallet]')
    .replace(/\b[1-9A-HJ-NP-Za-km-z]{32,44}\b/g, '[address]')
    .replace(/@([A-Za-z0-9_]{4,})/g, '@[user]')
    .replace(/https?:\/\/\S+/gi, '[url]');
}

/**
 * Heuristic extractor with reply-thread Q&A clustering.
 * Returns zero or more artefact events (usually 0 or 1).
 */
export function extractArtefactsFromMessage(message = {}, context = {}) {
  const {
    recent = [],
    config = {},
    minConfidence = config.artefactMinConfidence ?? 55,
    maxTextChars = config.artefactMaxTextChars ?? 700
  } = context;

  const text = String(message.text || message.caption || '').trim();
  if (looksLikeNoise(text)) return [];
  if (message.from?.is_bot) return [];

  const thread = resolveReplyThread(message, recent);
  let kind = classifyKind(text);
  let question = '';
  let answer = '';
  let summary = text;
  let messageIds = [message.message_id];

  if (thread && !QUESTION_RE.test(text) && looksSubstantive(text)) {
    kind = 'qa';
    question = thread.question;
    answer = [...thread.priorAnswers, text].join(' ');
    summary = `${question} → ${answer}`;
    messageIds = [...thread.messageIds, message.message_id];
  } else if (kind === 'qa' && QUESTION_RE.test(text)) {
    return [];
  }

  if (!kind) return [];
  if (kind === 'qa' && !answer) return [];
  if (!looksSubstantive(summary)) return [];

  const event = buildArtefactEvent({
    kind,
    summary,
    question,
    answer,
    text: summary,
    chat: message.chat || {},
    user: message.from || {},
    messageIds: [...new Set(messageIds.filter(Boolean))],
    replyToMessageId: message.reply_to_message?.message_id || null,
    agentDid: config.agentDid,
    communityId: config.communityId,
    communityName: config.communityName || message.chat?.title || '',
    communityType: config.communityType || message.chat?.type || 'telegram_group',
    policyId: config.policyId,
    maxTextChars,
    redact: config.artefactRedact !== false,
    testMode: config.testMode === true,
    provenance: 'telegram_observation',
    lifecycleStage: 'shared_memory'
  });

  if (Number(event.payload.confidence) < minConfidence) return [];
  return [event];
}

export function artefactToLocalSummary(event = {}) {
  const p = event.payload || {};
  return {
    id: event.id,
    kind: p.artefact_kind,
    title: p.title,
    summary: p.summary,
    confidence: p.confidence,
    topics: p.topics || [],
    timestamp: event.timestamp
  };
}
