import { createSampler } from './metrics.js';

export const inject = ['connection'];

export function apply(ctx) {
  // DSH checks source, authentication and owner access on exact Fetch routes.
  // No timer runs on the host: only an open, visible bar requests a reading.
  const sample = createSampler();
  ctx.connection.fetch.register({
    path: '/api/local-system-monitor', methods: ['GET'], requestBody: 'buffered',
    async fetch() {
      return Response.json(await sample(), { headers: { 'Cache-Control': 'private, no-store' } });
    },
  });
}
