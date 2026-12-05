/**
 * Customer room — the customer-facing screen of customer decision hearing
 * (CD-07). One process serves one tenant; it is operator-launched because it
 * is exposed publicly through the public ingress in front of it.
 *
 * Start: `KYBERION_CUSTOMER_ROOM_TENANT=<slug> node dist/presence/displays/customer-room/server.js`
 * after `pnpm run build:repo`. Binds loopback only. Configuration:
 *   KYBERION_CUSTOMER_ROOM_TENANT  (required) the tenant whose agendas this room opens
 *   KYBERION_CUSTOMER_ROOM_PORT    (default 3046)
 *   KYBERION_CUSTOMER_ROOM_TRUSTED_PROXIES (default empty = trust nobody) IPs / CIDRs of
 *                                  the reverse proxy in front; only from these peers is the
 *                                  client address read from X-Forwarded-For (the proxy
 *                                  must append to it; RFC 7239 Forwarded is never read)
 */
import express from 'express';
import { createServer } from 'node:http';
import * as path from 'node:path';
import { logger } from '@agent/core/core';
import { getRegisteredEnvText } from '@agent/core/foundation';
import { loadVocabularyCatalog } from '@agent/core/knowledge/vocabulary-catalog';
import { pathResolver } from '@agent/core/path-resolver';
import { installProcessGuards } from '@agent/core/process-guards';
import { parseTrustedProxies, type TrustedProxies } from '@agent/core/foundation/rate-limit';
import { safeReadFile } from '@agent/core/secure-io';
import { createFacadeSpawner } from './src/server/facade.js';
import {
  attachCustomerRoomLiveWs,
  createLiveSessionManager,
  type LiveSessionManager,
} from './src/server/live-relay.js';
import { buildBundles, renderCustomerRoomPage } from './src/server/page.js';
import { registerCustomerRoomRoutes } from './src/server/routes.js';
import { isValidTenantSlug, TENANT_SLUG_PATTERN } from '@agent/core/foundation/scope';

export { TENANT_SLUG_PATTERN };

/** The configured tenant, or null when missing or not a valid slug. */
export function resolveRoomTenant(raw: string | undefined): string | null {
  const value = (raw ?? '').trim();
  return isValidTenantSlug(value) ? value : null;
}

export function createCustomerRoomApp(
  tenant: string,
  trustedProxies?: TrustedProxies,
  liveManager?: LiveSessionManager
): express.Express {
  const app = express();
  const staticDir = pathResolver.rootResolve('presence/displays/customer-room/static');
  const template = String(
    safeReadFile(path.join(staticDir, 'index.html'), { encoding: 'utf8' }) ?? ''
  );
  const bundles = buildBundles(loadVocabularyCatalog());
  registerCustomerRoomRoutes(app, {
    spawner: createFacadeSpawner({ tenant }),
    staticDir,
    jsDir: pathResolver.rootResolve('dist/presence/displays/customer-room/src/app'),
    liveManager,
    renderPage: (acceptLanguage) => renderCustomerRoomPage(template, bundles, acceptLanguage),
    trustedProxies,
    // A facade failure carries a diagnostic code: a warning, so it survives the default level.
    log: (message) =>
      message.includes('(diagnostic:') ? logger.warn(message) : logger.info(message),
  });
  return app;
}

function main(): void {
  installProcessGuards('customer-room');
  const tenant = resolveRoomTenant(getRegisteredEnvText('KYBERION_CUSTOMER_ROOM_TENANT'));
  if (!tenant) {
    logger.error(
      '[customer-room] not started — KYBERION_CUSTOMER_ROOM_TENANT is missing or not a valid tenant slug | set it to the tenant slug this room serves | presence/displays/customer-room/README.md'
    );
    process.exitCode = 1;
    return;
  }
  const proxies = parseTrustedProxies(
    getRegisteredEnvText('KYBERION_CUSTOMER_ROOM_TRUSTED_PROXIES')
  );
  if (proxies.invalid.length > 0) {
    logger.error(
      `[customer-room] not started — KYBERION_CUSTOMER_ROOM_TRUSTED_PROXIES has entries that are not an IP or CIDR (${proxies.invalid.join(', ')}) | list only the reverse proxy's addresses, e.g. 127.0.0.1,::1 | presence/displays/customer-room/README.md`
    );
    process.exitCode = 1;
    return;
  }
  const port = Number(getRegisteredEnvText('KYBERION_CUSTOMER_ROOM_PORT') || 3046);
  const liveManager = createLiveSessionManager({
    log: (message) => logger.info(message),
  });
  const server = createServer(createCustomerRoomApp(tenant, proxies.proxies, liveManager));
  attachCustomerRoomLiveWs(server, liveManager);
  server.listen(port, '127.0.0.1', () => {
    logger.info(
      `[customer-room] listening on http://127.0.0.1:${port} (tenant: ${tenant}, trusted proxies: ${proxies.proxies.size})`
    );
  });
}

if (process.argv[1]?.endsWith('server.js') || process.argv[1]?.endsWith('server.ts')) {
  main();
}
