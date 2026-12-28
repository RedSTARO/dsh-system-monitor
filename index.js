import { createSampler } from './metrics.js';

export const inject = ['connection'];

export function apply(ctx) {
  // DSH checks source, authentication and owner access on exact Fetch routes.
  // Only a visible bar or settings page requests a reading.
  const sample = createSampler();
  ctx.effect(() => sample.dispose);
  ctx.connection.fetch.register({
    path: '/api/local-system-monitor', methods: ['GET'], requestBody: 'buffered',
    async fetch() {
      return Response.json(await sample(), { headers: { 'Cache-Control': 'private, no-store' } });
    },
  });
}
