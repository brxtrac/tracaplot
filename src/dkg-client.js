import { existsSync, readFileSync } from 'node:fs';
import { createHmac } from 'node:crypto';
import { pathToFileURL } from 'node:url';

export const NS = 'https://tracaplot.org/ontology#';
const MAX_EVIDENCE_ITEMS = 12;
const MAX_EVIDENCE_LENGTH = 500;
const SHARE_RETRY_DELAYS_MS = [250, 1000];
const ADAPTER_PACKAGE = '@origintrail-official/dkg-adapter-openclaw';
const ADAPTER_PATHS = [
  '/usr/lib/node_modules/@origintrail-official/dkg-adapter-openclaw/dist/index.js',
  '/root/.dkg/releases/current/node_modules/@origintrail-official/dkg-adapter-openclaw/dist/index.js',
  '/usr/lib/node_modules/@origintrail-official/dkg/node_modules/@origintrail-official/dkg-adapter-openclaw/dist/index.js'
];
const DCTERMS_CREATED = 'http://purl.org/dc/terms/created';
const COMPACT_DCTERMS_CREATED = 'dcterms:created';
const SEARCH_STOP_WORDS = new Set(['about', 'from', 'have', 'into', 'that', 'this', 'what', 'when', 'where', 'which', 'with', 'would']);

function literal(value) {
  return JSON.stringify(String(value));
}

function cleanValue(value = '') {
  if (value && typeof value === 'object' && 'value' in value) return cleanValue(value.value);
  return String(value).replace(/^"/, '').replace(/"(?:\^\^<[^>]+>)?$/, '');
}

function searchTokens(value = '') {
  return [...new Set(String(value).toLowerCase().match(/[\p{L}\p{N}_-]{3,}/gu) || [])]
    .filter((token) => !SEARCH_STOP_WORDS.has(token))
    .slice(0, 8);
}

function redactSharedText(value = '') {
  return String(value)
    .replace(/\b0x[a-fA-F0-9]{40}\b/g, '0x[wallet]')
    .replace(/\b[1-9A-HJ-NP-Za-km-z]{32,44}\b/g, '[address]')
    .replace(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi, '[email]')
    .replace(/(?<![\p{L}\p{N}])\+?\d[\d\s().-]{5,}\d(?![\p{L}\p{N}])/gu, (match) => {
      const digits = match.replace(/\D/g, '').length;
      return digits >= 7 && digits <= 15 ? '[phone]' : match;
    })
    .replace(/@([A-Za-z0-9_]{4,})/g, '@[user]')
    .replace(/https?:\/\/\S+/gi, '[url]');
}

function artefactsFromBindings(bindings = []) {
  const byId = new Map();
  for (const binding of bindings) {
    const row = {
      subject: cleanValue(binding.s),
      eventId: cleanValue(binding.eventId),
      kind: cleanValue(binding.kind),
      title: cleanValue(binding.title),
      summary: cleanValue(binding.summary),
      question: cleanValue(binding.question),
      answer: cleanValue(binding.answer),
      confidence: cleanValue(binding.confidence),
      created: cleanValue(binding.created),
      topic: cleanValue(binding.topic),
      provenance: cleanValue(binding.provenance),
      sourceExcerpt: cleanValue(binding.sourceExcerpt),
      evidenceText: cleanValue(binding.evidenceText)
    };
    const key = row.eventId || row.subject;
    if (!key) continue;
    const existing = byId.get(key);
    if (!existing) {
      byId.set(key, {
        ...row,
        topics: row.topic ? [row.topic] : [],
        evidence: row.evidenceText ? [row.evidenceText] : []
      });
      continue;
    }
    if (row.topic && !existing.topics.includes(row.topic)) existing.topics.push(row.topic);
    if (row.evidenceText && !existing.evidence.includes(row.evidenceText)) existing.evidence.push(row.evidenceText);
  }
  return [...byId.values()];
}

function artefactSelect(graph, filters = []) {
  return `
    SELECT ?s ?eventId ?kind ?title ?summary ?question ?answer ?confidence ?created ?topic ?provenance ?sourceExcerpt ?evidenceText
    WHERE {
      GRAPH ?g {
        ?s <${NS}artefactKind> ?kind .
        OPTIONAL { ?s <${NS}eventId> ?eventId . }
        OPTIONAL { ?s <${NS}title> ?title . }
        OPTIONAL { ?s <${NS}summary> ?summary . }
        OPTIONAL { ?s <${NS}question> ?question . }
        OPTIONAL { ?s <${NS}answer> ?answer . }
        OPTIONAL { ?s <${NS}confidence> ?confidence . }
        OPTIONAL { ?s <${DCTERMS_CREATED}> ?createdFull . }
        OPTIONAL { ?s <${COMPACT_DCTERMS_CREATED}> ?createdCompact . }
        BIND(COALESCE(?createdFull, ?createdCompact) AS ?created)
        OPTIONAL { ?s <${NS}topic> ?topic . }
        OPTIONAL { ?s <${NS}provenance> ?provenance . }
        OPTIONAL { ?s <${NS}sourceExcerpt> ?sourceExcerpt . }
        OPTIONAL { ?s <${NS}hasEvidence> ?evidence . ?evidence <${NS}evidenceText> ?evidenceText . }
        ${filters.join('\n        ')}
      }
      FILTER(STR(?g) = ${literal(graph)} || STRSTARTS(STR(?g), ${literal(`${graph}/`)}))
      FILTER(CONTAINS(STR(?g), "_shared_memory") || CONTAINS(STR(?g), "_working_memory") || CONTAINS(STR(?g), "/assertion/"))
    }
    ORDER BY DESC(STR(?created))
  `;
}

function recentArtefactPageSelect(graph, filters, limit, offset) {
  return `
    SELECT ?s (MAX(STR(?createdValue)) AS ?created)
    WHERE {
      GRAPH ?g {
        ?s <${NS}artefactKind> ?kind .
        OPTIONAL { ?s <${DCTERMS_CREATED}> ?createdFull . }
        OPTIONAL { ?s <${COMPACT_DCTERMS_CREATED}> ?createdCompact . }
        BIND(COALESCE(?createdFull, ?createdCompact) AS ?createdValue)
        ${filters.join('\n        ')}
      }
      FILTER(STR(?g) = ${literal(graph)} || STRSTARTS(STR(?g), ${literal(`${graph}/`)}))
      FILTER(CONTAINS(STR(?g), "_shared_memory") || CONTAINS(STR(?g), "_working_memory") || CONTAINS(STR(?g), "/assertion/"))
    }
    GROUP BY ?s
    ORDER BY DESC(?created) DESC(STR(?s))
    LIMIT ${limit}
    OFFSET ${offset}
  `;
}

function sparqlIri(value = '') {
  const iri = String(value);
  if (!/^(?:https?|urn|did):[^<>"{}|^`\\\s]+$/.test(iri)) {
    throw new Error(`DKG query returned invalid artefact subject: ${iri}`);
  }
  return `<${iri}>`;
}

function boundedList(values = [], limit = MAX_EVIDENCE_ITEMS, itemLength = MAX_EVIDENCE_LENGTH) {
  return values
    .filter((value) => value !== null && value !== undefined && String(value).length)
    .slice(0, limit)
    .map((value) => String(value).slice(0, itemLength));
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function withTimeout(promise, ms, label = 'operation') {
  let timeout;
  const timer = new Promise((_, reject) => {
    timeout = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
  });
  return Promise.race([promise, timer]).finally(() => clearTimeout(timeout));
}

function normalizedIdentity(value = '') {
  return String(value).toLowerCase().replace(/^@/, '').replace(/[^\p{L}\p{N}_-]/gu, '');
}

function pseudonym(key, kind, value = '') {
  const normalized = normalizedIdentity(value);
  if (!normalized) return '';
  return `hmac:v1:${createHmac('sha256', key).update(`${kind}:${normalized}`).digest('hex')}`;
}

function assertionNameForEvent(event = {}) {
  return `tracaplot-artefact-${String(event.id || 'unknown').toLowerCase().replace(/[^a-z0-9-]/g, '-').replace(/^-+|-+$/g, '').slice(0, 80) || 'event'}`;
}

function isRetryableDkgError(error) {
  const message = error instanceof Error ? error.message : String(error || '');
  return /timeout|timed?\s*out|econnreset|econnrefused|enetunreach|socket|fetch failed|temporar|503|502|504|429/i.test(message);
}

async function loadOpenClawAdapter(config = {}) {
  const candidates = [
    config.openClawDkgAdapterPath,
    ADAPTER_PACKAGE,
    ...ADAPTER_PATHS
  ].filter(Boolean);
  const errors = [];
  for (const candidate of candidates) {
    try {
      if (candidate.startsWith('/') && !existsSync(candidate)) continue;
      const specifier = candidate.startsWith('/') ? pathToFileURL(candidate).href : candidate;
      return await import(specifier);
    } catch (error) {
      errors.push(`${candidate}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  throw new Error(`OpenClaw DKG adapter is not available. Install ${ADAPTER_PACKAGE} or set OPENCLAW_DKG_ADAPTER_PATH. ${errors.join(' | ')}`);
}

function readPackageVersion(path = '') {
  try {
    if (!path || !existsSync(path)) return '';
    return JSON.parse(readFileSync(path, 'utf8')).version || '';
  } catch {
    return '';
  }
}

function adapterPackagePath(candidate = '') {
  if (!candidate.startsWith('/')) return '';
  const marker = '/dist/index.js';
  return candidate.endsWith(marker) ? `${candidate.slice(0, -marker.length)}/package.json` : '';
}

/**
 * Map a Conversation Artefact event into DKG triples.
 * Raw Telegram IDs stay out of shared triples; HMAC tokens are used instead.
 */
export function artefactTriples(event, pseudonymKey = '') {
  const subject = `${NS}artefact/${event.id}`;
  const payload = event.payload || {};
  // Shared-memory protection is unconditional, even when a local event retains raw text.
  const protect = redactSharedText;
  const evidence = boundedList([
    protect(payload.summary),
    payload.question && `Q: ${protect(payload.question)}`,
    payload.answer && `A: ${protect(payload.answer)}`,
    ...(payload.topics || []).map((topic) => `topic:${protect(topic)}`)
  ].filter(Boolean));

  const triples = [
    { subject, predicate: 'rdf:type', object: `${NS}ConversationArtefact` },
    { subject, predicate: 'rdf:type', object: 'http://dkg.io/ontology#KnowledgeAsset' },
    { subject, predicate: `${NS}eventId`, object: literal(event.id) },
    { subject, predicate: `${NS}eventType`, object: literal(event.event_type || 'conversation_artefact') },
    { subject, predicate: `${NS}artefactKind`, object: literal(payload.artefact_kind || '') },
    { subject, predicate: `${NS}title`, object: literal(protect(payload.title).slice(0, MAX_EVIDENCE_LENGTH)) },
    { subject, predicate: `${NS}summary`, object: literal(protect(payload.summary).slice(0, MAX_EVIDENCE_LENGTH)) },
    { subject, predicate: `${NS}question`, object: literal(protect(payload.question).slice(0, MAX_EVIDENCE_LENGTH)) },
    { subject, predicate: `${NS}answer`, object: literal(protect(payload.answer).slice(0, MAX_EVIDENCE_LENGTH)) },
    { subject, predicate: `${NS}lifecycleStage`, object: literal(payload.lifecycle_stage || 'shared_memory') },
    { subject, predicate: `${NS}publicationStatus`, object: literal(payload.publication_status || 'shared_memory') },
    { subject, predicate: DCTERMS_CREATED, object: `${literal(event.timestamp)}^^<http://www.w3.org/2001/XMLSchema#dateTime>` },
    { subject, predicate: 'dcterms:creator', object: literal(event.agentDid) },
    { subject, predicate: `${NS}communityType`, object: literal(payload.community_type || 'telegram_group') },
    { subject, predicate: `${NS}policyId`, object: literal(payload.policy_id || 'default') },
    { subject, predicate: `${NS}confidence`, object: literal(payload.confidence ?? '') },
    { subject, predicate: `${NS}localConfidence`, object: literal(payload.local_confidence ?? '') },
    { subject, predicate: `${NS}provenance`, object: literal(payload.provenance || '') },
    { subject, predicate: `${NS}textFingerprint`, object: literal(payload.text_fingerprint || '') },
    { subject, predicate: `${NS}sourceExcerpt`, object: literal(protect(payload.source_message_text_excerpt).slice(0, MAX_EVIDENCE_LENGTH)) },
    { subject, predicate: `${NS}testMode`, object: literal(payload.test_mode ? 'true' : '') }
  ];

  for (const topic of boundedList(payload.topics || [], 12, 80)) {
    triples.push({ subject, predicate: `${NS}topic`, object: literal(protect(topic)) });
  }
  evidence.forEach((item, index) => {
    const fact = `${subject}/evidence/${index + 1}`;
    triples.push({ subject, predicate: `${NS}hasEvidence`, object: fact });
    triples.push({ subject: fact, predicate: 'rdf:type', object: `${NS}EvidenceItem` });
    triples.push({ subject: fact, predicate: `${NS}evidenceText`, object: literal(item) });
    triples.push({ subject: fact, predicate: `${NS}evidenceIndex`, object: literal(index + 1) });
  });

  // Shared memory uses pseudonyms only for identity/community linkage.
  const shared = [...triples];
  const addToken = (predicate, kind, value) => {
    const token = pseudonym(pseudonymKey, kind, value);
    if (token) shared.push({ subject, predicate: `${NS}${predicate}`, object: literal(token) });
  };
  addToken('communityToken', 'community', payload.community_id || event.chat?.id || '');
  addToken('actorIdentity', 'telegram-user', event.user?.id || '');
  if (event.user?.username) addToken('actorAliasToken', 'telegram-alias', event.user.username);

  return shared.filter((triple) => {
    // Drop empty literals
    if (typeof triple.object === 'string' && triple.object === '""') return false;
    return true;
  });
}

export class DkgClient {
  constructor(config, { adapterClient = null, adapterLoader = loadOpenClawAdapter } = {}) {
    this.config = config;
    this.pseudonymKey = config.dkgPseudonymKey || `tracaplot-context:${config.contextGraph}`;
    this.contextReady = false;
    this.adapterClient = adapterClient;
    this.adapterLoader = adapterLoader;
  }

  async client() {
    if (this.adapterClient) return this.adapterClient;
    const { DkgDaemonClient } = await this.adapterLoader(this.config);
    this.adapterClient = new DkgDaemonClient({
      baseUrl: this.config.dkgNodeUrl,
      apiToken: this.config.dkgAuthToken,
      timeoutMs: this.config.telegramTimeoutMs || 30000
    });
    return this.adapterClient;
  }

  async runtimeStatus() {
    const status = {
      mode: 'openclaw-dkg-adapter',
      contextGraph: this.config.contextGraph,
      dkgNodeUrlConfigured: Boolean(this.config.dkgNodeUrl),
      adapterPackage: ADAPTER_PACKAGE,
      adapterVersion: '',
      adapterPath: '',
      capabilities: {
        workingMemoryAssertions: false,
        sharedWorkingMemory: false,
        query: false
      },
      ok: false,
      error: ''
    };
    for (const candidate of [this.config.openClawDkgAdapterPath, ...ADAPTER_PATHS].filter(Boolean)) {
      const packagePath = adapterPackagePath(candidate);
      const version = readPackageVersion(packagePath);
      if (version) {
        status.adapterPath = candidate;
        status.adapterVersion = version;
        break;
      }
    }
    try {
      const client = await this.client();
      status.capabilities = {
        workingMemoryAssertions: typeof client.createKnowledgeAsset === 'function',
        sharedWorkingMemory: typeof client.knowledgeAssetShare === 'function' || typeof client.createKnowledgeAsset === 'function' || typeof client.share === 'function',
        query: typeof client.query === 'function'
      };
      status.ok = status.capabilities.query && status.capabilities.sharedWorkingMemory;
    } catch (error) {
      status.error = error instanceof Error ? error.message : String(error);
    }
    return status;
  }

  async ensureContextGraph() {
    if (this.config.dkgWrites === false) {
      this.contextReady = true;
      return;
    }
    if (this.contextReady) return;
    try {
      const client = await this.client();
      await client.createContextGraph(
        this.config.contextGraph,
        'TRACaPlot Community Memory',
        'DKG v10 Context Graph for OriginTrail community conversation artefacts: questions, answers, announcements, decisions, and timelines.'
      );
    } catch (error) {
      const output = error instanceof Error ? error.message : String(error);
      if (/timeout|timed?\s*out|aborted due to timeout/i.test(output)) {
        this.contextReady = true;
        return;
      }
      if (!/exists|already|duplicate/i.test(output)) throw error;
    }
    this.contextReady = true;
  }

  async writeArtefact(event) {
    if (this.config.dkgWrites === false) {
      return {
        mode: 'dkg-disabled',
        output: 'DKG writes disabled by TRACAPLOT_DKG_WRITES=false',
        subject: `${NS}artefact/${event.id}`,
        eventId: event.id,
        triples: artefactTriples(event, this.pseudonymKey)
      };
    }
    if (Buffer.byteLength(this.config.dkgPseudonymKey || '', 'utf8') < 32) {
      throw new Error('TRACAPLOT_DKG_PSEUDONYM_KEY must be at least 32 bytes when DKG writes are enabled');
    }
    await this.ensureContextGraph();
    const triples = artefactTriples(event, this.pseudonymKey);
    const client = await this.client();
    const subject = `${NS}artefact/${event.id}`;
    const assertionName = assertionNameForEvent(event);
    const write = await this.writeThroughMemoryLifecycle(client, assertionName, triples);
    return {
      mode: 'openclaw-dkg-adapter',
      subject,
      assertionName,
      eventId: event.id,
      shareOperation: write.shareOperationId || write.workspaceOperationId || '',
      graph: write.graph || `did:dkg:context-graph:${this.config.contextGraph}/_shared_memory`,
      ual: write.graph || `did:dkg:context-graph:${this.config.contextGraph}/_shared_memory`,
      triplesWritten: write.triplesWritten ?? triples.length,
      triples
    };
  }

  async writeThroughMemoryLifecycle(client, name, triples) {
    if (typeof client.createKnowledgeAsset === 'function' && this.config.publishToSharedMemory !== false) {
      return this.knowledgeAssetWithRetry(client, name, triples);
    }
    return this.shareWithRetry(client, triples);
  }

  async knowledgeAssetWithRetry(client, name, triples) {
    const attempts = [0, ...SHARE_RETRY_DELAYS_MS];
    let lastError;
    for (let index = 0; index < attempts.length; index += 1) {
      if (attempts[index] > 0) await sleep(attempts[index]);
      try {
        const created = await client.createKnowledgeAsset(this.config.contextGraph, name, {
          quads: triples,
          alsoShareSwm: true
        });
        return {
          assertionName: name,
          assertionUri: created?.assertionUri || created?.knowledgeAssetUri || '',
          shareOperationId: created?.shareOperationId || created?.workspaceOperationId || '',
          graph: created?.graph || `did:dkg:context-graph:${this.config.contextGraph}/_shared_memory`,
          triplesWritten: created?.triplesWritten ?? created?.written ?? triples.length,
          knowledgeAsset: created
        };
      } catch (error) {
        lastError = error;
        if (!isRetryableDkgError(error) || index === attempts.length - 1) throw error;
      }
    }
    throw lastError;
  }

  async shareWithRetry(client, triples) {
    const attempts = [0, ...SHARE_RETRY_DELAYS_MS];
    let lastError;
    for (let index = 0; index < attempts.length; index += 1) {
      if (attempts[index] > 0) await sleep(attempts[index]);
      try {
        return await client.share(this.config.contextGraph, triples, { localOnly: false });
      } catch (error) {
        lastError = error;
        if (!isRetryableDkgError(error) || index === attempts.length - 1) throw error;
      }
    }
    throw lastError;
  }

  async queryBindings(sparql, options = {}) {
    if (this.config.dkgReads === false) return [];
    const client = await this.client();
    const response = await withTimeout(
      client.query(sparql, { timeoutMs: options.timeoutMs || this.config.dkgQueryTimeoutMs || 4000 }),
      (options.timeoutMs || this.config.dkgQueryTimeoutMs || 4000) + 1000,
      'DKG query'
    );
    return response?.result?.bindings || response?.bindings || [];
  }

  async queryRecentArtefacts({ limit = 10, offset = 0, kind = '', topic = '', communityId = '', since = '' } = {}) {
    const graph = `did:dkg:context-graph:${this.config.contextGraph}`;
    const want = Math.max(1, Math.min(50, Number(limit) || 10));
    const skip = Math.max(0, Math.min(500, Number(offset) || 0));
    // DKG may store rdf:type as a compact token; match on artefactKind (always present).
    const filters = [];
    if (kind) filters.push(`FILTER(LCASE(STR(?kind)) = ${literal(String(kind).toLowerCase())})`);
    if (topic) filters.push(`?s <${NS}topic> ?topicFilter . FILTER(LCASE(STR(?topicFilter)) = ${literal(String(topic).toLowerCase())})`);
    if (communityId) {
      const communityToken = pseudonym(this.pseudonymKey, 'community', communityId);
      filters.push(`?s <${NS}communityToken> ${literal(communityToken)} .`);
    }
    const sinceMs = Date.parse(since);
    if (Number.isFinite(sinceMs)) {
      filters.push(`FILTER(BOUND(?createdValue) && STR(?createdValue) > ${literal(new Date(sinceMs).toISOString())})`);
    }
    const page = await this.queryBindings(recentArtefactPageSelect(graph, filters, want, skip));
    page.sort((a, b) => cleanValue(b.created).localeCompare(cleanValue(a.created)) || cleanValue(b.s).localeCompare(cleanValue(a.s)));
    const subjects = [...new Set(page.map((binding) => cleanValue(binding.s)).filter(Boolean))];
    if (!subjects.length) return [];

    const values = `VALUES ?s { ${subjects.map(sparqlIri).join(' ')} }`;
    const bindings = await this.queryBindings(artefactSelect(graph, [values]));
    const bySubject = new Map(artefactsFromBindings(bindings).map((item) => [item.subject, item]));
    return subjects.map((subject) => bySubject.get(subject)).filter(Boolean);
  }

  async queryByText(queryText = '', { limit = 5, communityId = '' } = {}) {
    const needle = String(queryText || '').trim().toLowerCase();
    if (!needle) return [];
    const tokens = searchTokens(needle);
    if (!tokens.length) return [];
    const graph = `did:dkg:context-graph:${this.config.contextGraph}`;
    const searchable = `LCASE(CONCAT(COALESCE(STR(?title), ""), " ", COALESCE(STR(?summary), ""), " ", COALESCE(STR(?question), ""), " ", COALESCE(STR(?answer), ""), " ", COALESCE(STR(?topic), ""), " ", COALESCE(STR(?evidenceText), "")))`;
    const tokenFilter = tokens.map((token) => `CONTAINS(${searchable}, ${literal(token)})`).join(' || ');
    const filters = [`FILTER(${tokenFilter})`];
    if (communityId) {
      const communityToken = pseudonym(this.pseudonymKey, 'community', communityId);
      filters.push(`?s <${NS}communityToken> ${literal(communityToken)} .`);
    }
    const bindings = await this.queryBindings(`${artefactSelect(graph, filters)} LIMIT ${Math.max(100, Math.min(500, Number(limit) * 40))}`);
    const scored = artefactsFromBindings(bindings).map((item) => {
      const topics = (item.topics || []).join(' ');
      const evidence = (item.evidence || []).join(' ');
      const primary = `${item.title} ${item.question} ${item.answer} ${topics}`.toLowerCase();
      const hay = `${primary} ${item.summary} ${item.sourceExcerpt} ${evidence}`.toLowerCase();
      let score = 0;
      for (const token of tokens) {
        if (hay.includes(token)) score += 2;
        if (primary.includes(token)) score += 2;
      }
      if (hay.includes(needle)) score += 5;
      score += Math.min(2, Number(item.confidence || 0) / 50);
      return { ...item, score, matchedTokens: tokens.filter((token) => hay.includes(token)) };
    }).filter((item) => item.score > 0);
    scored.sort((a, b) => b.score - a.score || String(b.created).localeCompare(String(a.created)));
    return scored.slice(0, limit);
  }
}
