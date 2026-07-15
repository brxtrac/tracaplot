import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { resolve } from 'node:path';

const CONTEXT_GRAPH_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}(?:\/[a-zA-Z0-9][a-zA-Z0-9_-]{0,63})?$/;

function parseBoolean(value, fallback = false) {
  if (value === undefined || value === '') return fallback;
  if (/^(true|1|yes)$/i.test(value)) return true;
  if (/^(false|0|no)$/i.test(value)) return false;
  throw new Error(`Invalid boolean value: ${value}`);
}

function readLocalDkgToken() {
  const tokenPath = resolve(homedir(), '.dkg', 'auth.token');
  if (!existsSync(tokenPath)) return '';
  return readFileSync(tokenPath, 'utf8')
    .split('\n')
    .map((line) => line.trim())
    .find((line) => line && !line.startsWith('#')) || '';
}

function loadDotEnv(env = process.env) {
  const envPath = resolve(process.cwd(), '.env');
  if (!existsSync(envPath)) return env;
  const merged = { ...env };
  for (const line of readFileSync(envPath, 'utf8').split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim();
    let value = trimmed.slice(eq + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    if (merged[key] === undefined) merged[key] = value;
  }
  return merged;
}

export function loadConfig(rawEnv = process.env) {
  const env = loadDotEnv(rawEnv);
  const contextGraph = env.TRACAPLOT_CONTEXT_GRAPH || 'tracaplot';
  const telegramTimeoutMs = Number(env.TRACAPLOT_TELEGRAM_TIMEOUT_MS || 30000);
  const dkgQueryTimeoutMs = Number(env.TRACAPLOT_DKG_QUERY_TIMEOUT_MS || 4000);
  const artefactMinConfidence = Number(env.TRACAPLOT_ARTEFACT_MIN_CONFIDENCE || 55);
  const artefactMaxTextChars = Number(env.TRACAPLOT_ARTEFACT_MAX_TEXT_CHARS || 700);
  const viewerPort = Number(env.TRACAPLOT_VIEWER_PORT || 4187);
  const adminIds = new Set((env.TRACAPLOT_ADMINS || '')
    .split(',')
    .map((id) => id.trim())
    .filter(Boolean));

  if (!CONTEXT_GRAPH_RE.test(contextGraph)) {
    throw new Error('TRACAPLOT_CONTEXT_GRAPH must be one or two slash-separated segments of letters, numbers, underscores, or hyphens');
  }
  if (!Number.isFinite(telegramTimeoutMs) || telegramTimeoutMs < 5000) {
    throw new Error('TRACAPLOT_TELEGRAM_TIMEOUT_MS must be at least 5000');
  }
  if (!Number.isFinite(dkgQueryTimeoutMs) || dkgQueryTimeoutMs < 1000) {
    throw new Error('TRACAPLOT_DKG_QUERY_TIMEOUT_MS must be at least 1000');
  }
  if (!Number.isFinite(artefactMinConfidence) || artefactMinConfidence < 0 || artefactMinConfidence > 100) {
    throw new Error('TRACAPLOT_ARTEFACT_MIN_CONFIDENCE must be a number from 0 to 100');
  }
  if (!Number.isFinite(artefactMaxTextChars) || artefactMaxTextChars < 160 || artefactMaxTextChars > 2000) {
    throw new Error('TRACAPLOT_ARTEFACT_MAX_TEXT_CHARS must be a number from 160 to 2000');
  }
  if (!Number.isInteger(viewerPort) || viewerPort < 0 || viewerPort > 65535) {
    throw new Error('TRACAPLOT_VIEWER_PORT must be an integer from 0 to 65535');
  }
  if ([...adminIds].some((id) => !/^\d+$/.test(id))) {
    throw new Error('TRACAPLOT_ADMINS must contain numeric Telegram user IDs only');
  }

  const legacyStorePath = env.TRACAPLOT_LEGACY_STORE_PATH || env.TRACAPLOT_STORE_PATH || './data/tracaplot-events.jsonl';
  const databasePath = env.TRACAPLOT_DB_PATH || legacyStorePath.replace(/\.jsonl$/i, '.sqlite');

  return {
    telegramToken: env.TELEGRAM_BOT_TOKEN || '',
    adminIds,
    telegramTimeoutMs,
    dkgQueryTimeoutMs,
    dropPendingUpdatesOnStart: parseBoolean(env.TRACAPLOT_DROP_PENDING_UPDATES_ON_START, true),
    contextGraph,
    communityId: env.TRACAPLOT_COMMUNITY_ID || '',
    communityName: env.TRACAPLOT_COMMUNITY_NAME || '',
    communityType: env.TRACAPLOT_COMMUNITY_TYPE || 'telegram_group',
    policyId: env.TRACAPLOT_POLICY_ID || 'default',
    dkgMode: 'openclaw-adapter',
    dkgNodeUrl: env.DKG_NODE_URL || 'http://127.0.0.1:9200',
    dkgAuthToken: env.DKG_AUTH_TOKEN || readLocalDkgToken(),
    dkgReads: parseBoolean(env.TRACAPLOT_DKG_READS, true),
    dkgWrites: parseBoolean(env.TRACAPLOT_DKG_WRITES, true),
    dkgPseudonymKey: String(env.TRACAPLOT_DKG_PSEUDONYM_KEY || ''),
    openClawDkgAdapterPath: env.OPENCLAW_DKG_ADAPTER_PATH || '',
    storePath: databasePath,
    databasePath,
    legacyStorePath,
    agentDid: env.TRACAPLOT_AGENT_DID || 'did:dkg:agent:tracaplot',
    testMode: parseBoolean(env.TRACAPLOT_TEST_MODE, false),
    silentByDefault: parseBoolean(env.TRACAPLOT_SILENT_BY_DEFAULT, true),
    observeGroups: parseBoolean(env.TRACAPLOT_OBSERVE_GROUPS, true),
    publishToSharedMemory: parseBoolean(env.TRACAPLOT_PUBLISH_SWM, true),
    artefactMinConfidence,
    artefactMaxTextChars,
    artefactRedact: parseBoolean(env.TRACAPLOT_ARTEFACT_REDACT, true),
    botUsername: env.TRACAPLOT_BOT_USERNAME || 'TRACaPlot_bot',
    viewerHost: env.TRACAPLOT_VIEWER_HOST || '127.0.0.1',
    viewerPort
  };
}

export function validateDkgPseudonymKey(config) {
  if (config.dkgWrites === false) return;
  if (Buffer.byteLength(config.dkgPseudonymKey || '', 'utf8') < 32) {
    throw new Error('TRACAPLOT_DKG_PSEUDONYM_KEY must be at least 32 bytes when DKG writes are enabled');
  }
}
