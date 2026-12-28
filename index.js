import { createSampler } from './metrics.js';

export const inject = ['connection'];

export function apply(ctx) {
  // DSH checks source, authentication and owner access on exact Fetch routes.
  // No timer runs on the host: only an open, visible bar requests a reading.
  ctx.effect(() => {
    const sample = createSampler();
    const headers = { 'Cache-Control': 'private, no-store' };
    let active = true;
    const unregister = ctx.connection.fetch.register({
      path: '/api/local-system-monitor', methods: ['GET'], requestBody: 'buffered',
      async fetch() {
        // Do not start a read or deliver a late sample from a retired instance.
        const data = active ? await sample() : null;
        return active ? Response.json(data, { headers }) : new Response(null, { status: 503, headers });
      },
    });
    return () => { active = false; return unregister(); };
  });
}
