import { defaults, preferences, validDisplay, validSnapshot } from './src/display.js';

export function displayDomain(profile) {
  if (!profile) throw new Error('System monitor requires a profile');
  // The standard JSON backend is shared by profiles under the same DSH home.
  const suffix = profile.replace(/[^a-z0-9]/gu, c => `_${c.codePointAt(0).toString(16)}_`);
  return {
    name: `dsh_system_monitor_${suffix}`, version: 1, tables: {},
    global: {
      initial: { revision: 0, prefs: defaults },
      schema: {
        parse(value) {
          if (!validSnapshot(value) || !value.revision) throw new Error('Invalid system monitor settings');
          return { revision: value.revision, prefs: preferences(value.prefs) };
        },
      },
    },
  };
}

export function createDisplayStore(domain) {
  let queue = Promise.resolve(), closed = false;
  function snapshot() {
    if (closed) return null;
    try { return domain.global.get(); } catch { return null; }
  }
  function save(input, signal) {
    if (!input || Object.keys(input).length !== 2 || !Number.isSafeInteger(input.revision) ||
        input.revision < 0 || !validDisplay(input.patch, true)) return Promise.resolve({ status: 400 });
    // Compare at the write slot, not when the request arrived. Revision zero
    // allows only the first legacy import, including when several tabs start.
    const work = queue.then(async () => {
      const current = snapshot();
      if (!current || signal?.aborted) return { status: 503 };
      if (input.revision !== current.revision) return { status: 409, display: current };
      const next = { revision: current.revision + 1, prefs: preferences({ ...current.prefs, ...input.patch }) };
      if (!validSnapshot(next)) return { status: 503 };
      await domain.global.set(next);
      return { status: 200, display: next };
    }).catch(() => ({ status: 503 }));
    queue = work;
    return work;
  }
  return {
    snapshot, save,
    async close() { closed = true; await queue; await domain.close(); },
  };
}

export function reply(value, status = 200) {
  return Response.json(value, { status, headers: { 'Cache-Control': 'private, no-store' } });
}

export async function saveRequest(request, store) {
  const { headers, body, signal } = request;
  const reject = status => reply({ error: 'Invalid monitor settings request' }, status);
  if (!/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(headers.get('content-type')) ||
      headers.get('x-dsh-monitor') !== '1') return reject(415);
  const bytes = new Uint8Array(2048);
  if (!body) return reject(400);
  if (Number(headers.get('content-length')) > bytes.length) return reject(413);
  let size = 0, input;
  try {
    for await (const chunk of body.values({ preventCancel: true })) {
      if (size + chunk.byteLength > bytes.length) return reject(413);
      bytes.set(chunk, size);
      size += chunk.byteLength;
    }
    input = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, size)));
  } catch { return reject(400); }
  const { status, display } = await store.save(input, signal);
  if (status === 400) return reject(status);
  return reply(display ?? { error: 'Monitor settings unavailable' }, status);
}
