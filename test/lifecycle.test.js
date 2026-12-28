import test from 'node:test';
import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { runInNewContext } from 'node:vm';
import { defaults } from '../src/display.js';

const read = name => readFile(new URL(`../${name}`, import.meta.url), 'utf8');
const header = 'conversation.session.header.utilities';
const settings = 'settings.section';

test('the standalone client owns one polling loop and only imports old settings on an empty host', async context => {
  context.mock.timers.enable({ apis: ['setTimeout'] });
  const window = new EventTarget(), document = new EventTarget();
  const requests = [], effects = [], readers = [], slots = new Map();
  const keys = [], names = new Set();
  let entry, roster = [], width = 438, readings;
  window.__ModuleLoader__ = { load(value) { entry = value; } };
  window.localStorage = { getItem(key) { keys.push(key); return '{"level":"compact"}'; } };
  function fetch(path, options) {
    requests.push({ path, options });
    if (requests.length === 1) return Response.json({ warming: false, display: { revision: 0, prefs: defaults } });
    return new Promise(() => {});
  }
  runInNewContext(await read('client.js'), { window, document, AbortController, AbortSignal, fetch, setTimeout, clearTimeout }, { timeout: 1000 });
  assert.equal(entry.id, JSON.parse(await read('package.json')).name);
  const client = entry.factory(id => {
    assert.equal(id, 'react');
    return {
      createElement(type, props, ...children) {
        if (props?.room) readings = { type, props };
        return { type, props, children };
      },
      useSyncExternalStore(subscribe, snapshot) { readers.push(subscribe(() => {})); return snapshot(); },
      useRef: current => ({ current }), useMemo: compute => compute(), useId: () => 'id', useLayoutEffect() {},
      useState: initial => [typeof initial === 'function' ? initial() : initial?.width === 0 ? { width, height: 50 } : initial],
    };
  });
  assert.deepEqual([...client.inject].sort(), ['locale', 'slots']);
  const effect = setup => effects.push(setup());
  client.apply({
    effect,
    locale: { register(ns) { names.add(ns); return () => names.delete(ns); }, bind: () => key => key },
    slots: {
      inject(_, setup) { effect(setup); },
      register({ name, id }, component) {
        assert.equal(id, 'local-system-monitor');
        slots.set(name, component);
        return () => slots.delete(name);
      },
      subscribe(key) { assert.equal(key, 'conversation.view'); return () => {}; },
      entries(key) { assert.equal(key, 'conversation.view'); return roster; },
    },
  });
  assert.deepEqual([...slots.keys()], [header, settings, 'settings.section.icon']);
  assert.equal(requests.length, 0);
  assert.deepEqual(keys, []);
  const t = key => key === 'memory' ? '内存' : key;
  const show = () => slots.get(header)({ t, useDocumentPortal() {}, useDocumentViewport: () => ({ width, height: 720 }) });
  slots.get(settings)({ t });
  show();
  assert.equal(readings.props.room.tabs, false);
  assert.equal(requests.length, 1);
  const [{ path, options }] = requests;
  assert.equal(path, '/api/local-system-monitor');
  assert.equal(options.credentials, 'same-origin');
  assert.equal(options.redirect, 'error');
  await new Promise(setImmediate);
  assert.deepEqual(keys, ['dsh.systemMonitor.display.v1']);
  window.dispatchEvent(Object.assign(new Event('storage'), { key: 'unrelated' }));
  assert.equal(keys.length, 1);
  assert.equal(requests.length, 2);
  const save = requests[1];
  assert.equal(save.path, `${path}/preferences`);
  assert.equal(save.options.method, 'POST');
  assert.deepEqual(JSON.parse(save.options.body), { revision: 0, patch: { ...defaults, level: 'compact' } });
  roster = ['chat', 'trajectory'].map(id => ({ options: { id } }));
  for (const [size, level] of [[438, 'mini'], [600, 'compact']]) {
    width = size;
    show();
    assert.equal(readings.props.prefs.level, 'compact');
    const data = { cpu: 0, memory: { percent: 25, used: 1, total: 4 }, gpu: 50, disk: { percent: 75, used: 3, total: 4 } };
    const row = readings.type({ ...readings.props, state: { data, hasNetwork: false } });
    assert.equal(row.props['data-level'], level);
    const items = row.children[0];
    assert.deepEqual(Array.from(items, item => item.props.key), ['cpu', 'memory', 'gpu', 'disk']);
    items.forEach(({ children: [ring, label, number], props }, i) => {
      assert.equal(ring.type, 'svg');
      assert.equal(ring.children[0].type, 'circle');
      assert.equal(label.children[0], t(props.key));
      assert.equal(number.children[0], `${i * 25}%`);
    });
  }
  context.mock.timers.tick(defaults.seconds * 1000);
  assert.equal(requests.length, 3);
  assert.equal(requests[2].path, path);
  for (const off of readers.reverse()) off();
  assert.equal(requests[2].options.signal.aborted, true);
  assert.equal(getEventListeners(document, 'visibilitychange').length, 0);
  for (const off of effects.reverse()) off();
  assert.equal(save.options.signal.aborted, true);
  assert.equal(getEventListeners(window, 'storage').length, 0);
  assert.equal(slots.size, 0);
  assert.equal(names.size, 0);
});

// Host integration (Connection and storage) runs in host.test.js. Here we use
// the actual shipped slot declarations without active sessions or a browser.
const install = process.env.DSH_INSTALL_DIR;
const skip = !install || (install.includes('app.asar') && !process.versions.electron);
test('the official DSH conversation and settings slots support the built monitor',
  { skip: skip && 'Needs the DSH runtime' }, async t => {
    const require = createRequire(`${install}/package.json`);
    const cordis = require('@deepseek-ai/cordis');
    const ui = new cordis.Context();
    t.after(() => ui.fiber.dispose());

    const noop = () => {};
    const snapshot = value => ({ getSnapshot: () => value, set(next) { value = next; }, subscribe: () => noop });
    const modules = {
      '@deepseek-ai/cordis': cordis, zod: require('zod'),
      react: { Component: class {}, createContext: () => ({}), memo: fn => fn, forwardRef: fn => fn },
      '@deepseek-ai/dsh-client-store': { createSnapshotStore: snapshot, notifySubscribers: noop,
        defineStore: () => ({ create: () => ({ actions: {} }) }) },
    };
    async function load(path) {
      let entry;
      const window = new EventTarget();
      window.__ModuleLoader__ = { load(value) { entry = value; } };
      runInNewContext(await readFile(path, 'utf8'), { window, document: new EventTarget(), queueMicrotask,
        AbortController, TextDecoder, TextEncoder }, { timeout: 1000 });
      return entry.factory(id => modules[id] ?? {});
    }
    const slots = '@deepseek-ai/dsh-client-ui-slots/client';
    modules[slots] = await load(require.resolve(slots));
    const { SlotRegistry } = await load(require.resolve('@deepseek-ai/dsh-client-ui-renderer/client'));
    await ui.plugin(SlotRegistry);
    ui.slots.register({ name: 'root', children: {
      main: { kind: 'keyed', scope: 'root' }, 'sidebar.settings': { kind: 'single', scope: 'root' },
    } }, () => null);
    const conversation = await load(require.resolve('@deepseek-ai/dsh-client-ui-conversation/client'));
    const general = await load(require.resolve('@deepseek-ai/dsh-client-ui-settings-general/client'));
    const services = {
      locale: { register: () => noop, bind: () => key => key, subscribe: () => noop },
      configForms: { get: () => snapshot({}), developerTools: { enabled: snapshot(true) } },
      uiSession: { provide: noop }, remoteAccess: { whenAccess: (_, init) => init() }, remote: { $host: {} },
      shortcuts: { register: () => noop, registerFixed: () => noop, describeBinding: () => ({ keys: [] }) },
    };
    // Let the shipped halves name their own associated services ('.' in 0.3, ':' in 0.4).
    for (const id of new Set([...conversation.inject, ...general.inject])) {
      if (id !== 'slots') ui.provide(id, services[id] ?? {});
    }
    const client = ui.plugin(await load(new URL('../client.js', import.meta.url)));
    await client;
    await ui.plugin(general);
    await ui.plugin(conversation, { maxConcurrentFileUploads: 2 });
    const seats = [header, settings, 'settings.section.icon'];
    const present = name => ui.slots.entriesOfSlot(name).some(entry => entry.options.id === 'local-system-monitor');
    assert.equal(ui.slots.spec('conversation.view').kind, 'list');
    assert.equal(ui.slots.spec('conversation.input.activity').kind, 'single');
    for (const name of seats) assert.equal(present(name), true);
    await client.dispose();
    for (const name of seats) assert.equal(present(name), false);
    assert.ok(ui.slots.entriesOfSlot(settings).some(entry => entry.options.id === 'general'));
  });
