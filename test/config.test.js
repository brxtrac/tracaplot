import test from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig, validateDkgPseudonymKey } from '../src/config.js';

test('loadConfig applies TRACaPlot defaults', () => {
  const config = loadConfig({
    TELEGRAM_BOT_TOKEN: 'token',
    TRACAPLOT_DKG_PSEUDONYM_KEY: 'x'.repeat(32),
    DKG_NODE_URL: 'http://127.0.0.1:9200'
  });
  assert.equal(config.contextGraph, 'tracaplot');
  assert.equal(config.silentByDefault, true);
  assert.equal(config.observeGroups, true);
  assert.equal(config.agentDid, 'did:dkg:agent:tracaplot');
  assert.equal(config.viewerHost, '127.0.0.1');
  assert.equal(config.viewerPort, 4187);
  assert.doesNotThrow(() => validateDkgPseudonymKey(config));
});

test('loadConfig validates viewer port', () => {
  assert.equal(loadConfig({ TRACAPLOT_DKG_WRITES: 'false', TRACAPLOT_VIEWER_PORT: '0' }).viewerPort, 0);
  assert.throws(
    () => loadConfig({ TRACAPLOT_DKG_WRITES: 'false', TRACAPLOT_VIEWER_PORT: '65536' }),
    /integer from 0 to 65535/
  );
});

test('validateDkgPseudonymKey rejects short keys when writes enabled', () => {
  assert.throws(
    () => validateDkgPseudonymKey({ dkgWrites: true, dkgPseudonymKey: 'short' }),
    /32 bytes/
  );
});

test('loadConfig accepts only stable numeric Telegram admin IDs', () => {
  const config = loadConfig({ TRACAPLOT_ADMINS: '123,456', TRACAPLOT_DKG_WRITES: 'false' });
  assert.deepEqual([...config.adminIds], ['123', '456']);
  assert.throws(
    () => loadConfig({ TRACAPLOT_ADMINS: '@mutable_name', TRACAPLOT_DKG_WRITES: 'false' }),
    /numeric Telegram user IDs/
  );
});
