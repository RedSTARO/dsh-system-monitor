import { createSampler } from './metrics.js';
import { createDisplayStore, displayDomain, reply, saveRequest } from './settings.js';

export const inject = ['connection', 'storageDomain', 'profileContext'];

export async function apply(ctx) {
  const sample = createSampler();
  let active = true, store;
  // Own the sampler and storage handle even if unloading starts during open.
  ctx.effect(() => () => {
    active = false;
    sample.dispose();
    return store?.close();
  });
  store = createDisplayStore(await ctx.storageDomain.open(displayDomain(ctx.profileContext.name)));
  if (!active) return store.close();

  // DSH checks source, authentication and owner access on exact Fetch routes.
  ctx.effect(() => ctx.connection.fetch.register({
    path: '/api/local-system-monitor', methods: ['GET'], requestBody: 'buffered',
    async fetch() {
      // Never cache settings with a sample or publish a retired instance's data.
      const data = active ? await sample() : null;
      return active ? reply({ ...data, display: store.snapshot() }) : reply(null, 503);
    },
  }));
  ctx.effect(() => ctx.connection.fetch.register({
    path: '/api/local-system-monitor/preferences', methods: ['POST'], requestBody: 'streaming',
    async fetch(request) { return active ? saveRequest(request, store) : reply(null, 503); },
  }));
}
