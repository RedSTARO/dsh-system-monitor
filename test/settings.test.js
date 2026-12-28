import assert from 'node:assert/strict';
import test from 'node:test';
import { createDisplayStore, displayDomain, saveRequest } from '../settings.js';
import { defaults } from '../src/display.js';
import { createFeed, createPreferences } from '../src/model.js';

function fixture(onWrite) {
  const { global } = displayDomain('test');
  let value = global.initial;
  const writes = [];
  const store = createDisplayStore({
    global: {
      get: () => value,
      async set(next) {
        await onWrite?.(next);
        value = global.schema.parse(structuredClone(next));
        writes.push(value);
      },
    },
    async close() {},
  });
  return { store, writes };
}

test('profile names are isolated and bad persisted data is not silently replaced', () => {
  const profiles = ['web', 'desktop', 'WEB', 'a_b', 'a-5f-b', 'a_5f_b', '工作区'];
  const names = profiles.map(p => displayDomain(p).name);
  assert.equal(new Set(names).size, names.length);
  assert.ok(names.every(n => /^[a-z][a-z0-9_]*$/.test(n)));
  const { schema } = displayDomain('test').global;
  for (const record of [null, {}, { revision: 0, prefs: defaults }, { revision: 1, prefs: {} },
    { revision: 1, prefs: { ...defaults, cpu: 98 } }, { revision: 1, prefs: defaults, history: [] }]) {
    assert.throws(() => schema.parse(record));
  }
});

test('only a small JSON change with a valid revision and display fields is accepted', async () => {
  const { store, writes } = fixture();
  const headers = { 'Content-Type': 'application/json', 'X-DSH-Monitor': '1' };
  const post = (body, h = headers) => saveRequest(new Request('https://localhost/api/local-system-monitor/preferences', {
    method: 'POST', headers: h, body: typeof body === 'string' ? body : JSON.stringify(body),
  }), store);
  const change = { revision: 0, patch: { seconds: 3, visible: ['battery', 'cpu'] } };
  for (const value of [null, '!', { ...change, revision: -1 }, { ...change, revision: '0' },
    { ...change, extra: 1 }, { patch: change.patch }, { revision: 0 },
    ...[[], {}, { colors: 'constructor' }, { visible: [] }, { visible: ['cpu', 'cpu'] }, { visible: ['x'] },
      { seconds: '2' }, { seconds: 4 }, { level: 'mini' }, { network: {} }, { history: [1] },
      JSON.parse('{"__proto__":1}')].map(patch => ({ revision: 0, patch }))]) {
    assert.equal((await post(value)).status, 400);
  }
  assert.equal((await post(change, { 'Content-Type': 'application/json' })).status, 415);
  assert.equal((await post(change, { ...headers, 'Content-Type': 'text/plain' })).status, 415);
  assert.equal((await post(' '.repeat(2049))).status, 413);
  assert.equal(writes.length, 0);
  const saved = await post(change);
  assert.equal(saved.status, 200);
  assert.match(saved.headers.get('cache-control'), /no-store/);
  const expected = { revision: 1, prefs: { ...defaults, seconds: 3, visible: ['cpu', 'battery'] } };
  assert.deepEqual(await saved.json(), expected);
  const stale = await post(change);
  assert.equal(stale.status, 409);
  assert.deepEqual(await stale.json(), expected);
  assert.deepEqual(writes, [expected]);
});

test('two independent clients racing to migrate converge; reset persists over old browser data', async () => {
  const { store, writes } = fixture();
  const a = createPreferences(store.save, () => JSON.stringify({ seconds: 5 }));
  const b = createPreferences(store.save, () => JSON.stringify({ level: 'compact' }));
  await Promise.all([a.receive(store.snapshot()), b.receive(store.snapshot())]);
  assert.equal(writes.length, 1);
  assert.equal(a.snapshot().prefs.seconds, 5);
  assert.deepEqual(b.snapshot().prefs, a.snapshot().prefs);
  assert.equal(b.snapshot().status, 'conflict');
  await b.update({ colors: 'off' });
  a.receive(store.snapshot());
  assert.equal(a.snapshot().prefs.colors, 'off');
  await a.update(defaults);
  const reopened = createPreferences(store.save, () => JSON.stringify({ seconds: 5 }));
  await reopened.receive(store.snapshot());
  assert.deepEqual(reopened.snapshot().prefs, defaults);
  assert.equal(writes.length, 3);
});

test('rapid edits coalesce behind an outstanding write; polls never erase the preview', async () => {
  const gate = Promise.withResolvers();
  const { store, writes } = fixture(() => gate.promise);
  const p = createPreferences(store.save);
  p.receive(store.snapshot());
  const pending = p.update({ seconds: 1 });
  p.update({ level: 'compact' });
  p.update({ seconds: 3, colors: 'late' });
  p.receive(store.snapshot());
  assert.equal(p.snapshot().prefs.seconds, 3);
  assert.equal(store.snapshot().revision, 0);
  gate.resolve();
  await pending;
  assert.equal(writes.length, 2);
  assert.deepEqual(store.snapshot(), { revision: 2, prefs: { ...defaults, seconds: 3, level: 'compact', colors: 'late' } });
  assert.equal(p.snapshot().status, 'saved');
});

test('a failed write does not publish, poison the queue or leak the backend error', async () => {
  let fail = true;
  const { store } = fixture(() => { if (fail) throw Error('internal path'); });
  const input = { revision: 0, patch: { colors: 'off' } };
  assert.deepEqual(await store.save(input), { status: 503 });
  assert.equal(store.snapshot().revision, 0);
  fail = false;
  assert.equal((await store.save(input, AbortSignal.abort())).status, 503);
  assert.equal((await store.save(input)).status, 200);
  await store.close();
  assert.equal(store.snapshot(), null);
  assert.equal((await store.save({ ...input, revision: 1 })).status, 503);
});

test('a stale save response cannot undo a newer remote edit; unload cancels pending work', async () => {
  const gate = Promise.withResolvers();
  const p = createPreferences(() => gate.promise);
  p.receive({ revision: 1, prefs: defaults });
  const pending = p.update({ level: 'compact' });
  p.update({ seconds: 5 });
  p.receive({ revision: 3, prefs: { ...defaults, colors: 'early' } });
  gate.resolve({ status: 200, display: { revision: 2, prefs: { ...defaults, level: 'compact' } } });
  await pending;
  assert.equal(p.snapshot().status, 'conflict');
  assert.deepEqual(p.snapshot().prefs, { ...defaults, colors: 'early' });
  const closed = createPreferences((_, signal) => new Promise((resolve, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  }));
  closed.receive({ revision: 3, prefs: defaults });
  const aborted = closed.update({ colors: 'off' });
  closed.dispose();
  const last = closed.snapshot();
  await aborted;
  assert.equal(closed.snapshot(), last);
});

test('the existing metrics loop follows host intervals; background tabs resync on return', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const visibility = new EventTarget();
  const p = createPreferences(assert.fail);
  let count = 0, display = { revision: 1, prefs: { ...defaults, seconds: 5 } };
  const feed = createFeed(async () => ({ cpu: ++count, warming: false, display }), visibility, 2, p.receive);
  const off = p.subscribe(() => feed.setSeconds(p.snapshot().prefs.seconds));
  const release = feed.subscribe(() => {});
  await Promise.resolve();
  t.mock.timers.tick(4999);
  assert.equal(count, 1);
  display = { revision: 2, prefs: { ...defaults, seconds: 1 } };
  t.mock.timers.tick(1);
  await Promise.resolve();
  t.mock.timers.tick(1000);
  await Promise.resolve();
  assert.equal(count, 3);
  visibility.hidden = true;
  visibility.dispatchEvent(new Event('visibilitychange'));
  display = { revision: 3, prefs: { ...defaults, level: 'compact' } };
  t.mock.timers.tick(10000);
  assert.equal(count, 3);
  visibility.hidden = false;
  visibility.dispatchEvent(new Event('visibilitychange'));
  await Promise.resolve();
  assert.equal(p.snapshot().prefs.level, 'compact');
  release(); off(); p.dispose();
});
