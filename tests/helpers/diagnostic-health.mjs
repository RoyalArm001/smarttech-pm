// Test clients use the same signed diagnostic contract as the deployment worker.
import { signHealthProbe } from '../../lib/health-protocol.mjs';
import { loadConfig } from '../../src/core/config.mjs';
import { loadSharedEnv } from '../../lib/deployment.mjs';

export function diagnosticHealth(base, ctxOrConfig, headers = {}) {
  const cfg = ctxOrConfig.authSecret ? ctxOrConfig : loadConfig(loadSharedEnv(ctxOrConfig), { allowSetupMode: true });
  const url = new URL('/api/v1/internal/health', base);
  return fetch(url, { headers: { ...headers, ...signHealthProbe(cfg.authSecret, url) } });
}
