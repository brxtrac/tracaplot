import { loadConfig, validateDkgPseudonymKey } from './config.js';
import { DkgClient } from './dkg-client.js';
import { EventStore } from './store.js';
import { TracaplotBot } from './telegram.js';

export function createBot(env = process.env) {
  const config = loadConfig(env);
  validateDkgPseudonymKey(config);
  const store = new EventStore(config.databasePath || config.storePath, { legacyPath: config.legacyStorePath });
  const dkg = new DkgClient(config);
  return new TracaplotBot({ config, dkg, store });
}

export async function main() {
  const bot = createBot();
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  try {
    await bot.run({ signal: controller.signal });
  } finally {
    process.removeListener('SIGINT', stop);
    process.removeListener('SIGTERM', stop);
  }
}
