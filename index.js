import { createSampler } from './metrics.js';
import { createDisplayStore, displayDomain, reply, saveRequest } from './settings.js';

export const inject = ['connection', 'storageDomain', 'profileContext'];

export async function apply(ctx) {
  const store = createDisplayStore(await ctx.storageDomain.open(displayDomain(ctx.profileContext.name)));
  ctx.effect(() => () => store.close());
  // DSH checks source, authentication and owner access on exact Fetch routes.
  // Only a visible bar or settings page requests a reading.
  const sample = createSampler();
  ctx.effect(() => sample.dispose);
  ctx.connection.fetch.register({
    path: '/api/local-system-monitor', methods: ['GET'], requestBody: 'buffered',
    async fetch() {
      // Share the regular read cadence. A cached sample never caches settings.
      return reply({ ...await sample(), display: store.snapshot() });
    },
  });
  ctx.connection.fetch.register({
    path: '/api/local-system-monitor/preferences', methods: ['POST'], requestBody: 'streaming',
    fetch: request => saveRequest(request, store),
  });
}
