import test from 'node:test';
import assert from 'node:assert/strict';
import { preferences, defaults, metrics } from '../src/display.js';
import {
  createPreferences, tone, capacityText,
  speed, networkRates, available, batteryIssue, reading, placement, layout, createFeed,
} from '../src/model.js';
import en from '../locale/en.json' with { type: 'json' };
import zh from '../locale/zh.json' with { type: 'json' };

const views = ['chat', 'trajectory'];

test('an empty host imports the first valid legacy preferences, once', async () => {
  const prior = { level: 'compact', seconds: 3, visible: ['cpu', 'memory'], colors: 'late' };
  const writes = [];
  const prefs = createPreferences(async input => {
    writes.push(input);
    return { status: 200, display: { revision: input.revision + 1, prefs: { ...prior, ...input.patch } } };
  }, () => JSON.stringify(prior));
  assert.equal(prefs.snapshot().ready, false);
  await prefs.receive({ revision: 0, prefs: defaults });
  assert.deepEqual(prefs.snapshot().prefs, prior);
  assert.deepEqual(writes, [{ revision: 0, patch: prior }]);
  let header;
  const off = prefs.subscribe(() => { header = prefs.snapshot().prefs; });
  await prefs.update({ seconds: 1 });
  prefs.receive({ revision: 0, prefs: defaults });
  assert.deepEqual(header, { ...prior, seconds: 1 });
  assert.deepEqual(writes[1], { revision: 1, patch: { seconds: 1 } });
  assert.equal(writes.length, 2);
  off();
});

test('saved host preferences win over another browser and out-of-order replies', () => {
  let legacyReads = 0;
  const b = createPreferences(assert.fail, () => { legacyReads++; });
  const expected = { level: 'detailed', seconds: 5, visible: ['memory', 'disk'], colors: 'early' };
  let changes = 0;
  const stop = b.subscribe(() => ++changes);
  b.receive({ revision: 5, prefs: expected });
  b.receive({ revision: 5, prefs: expected });
  b.receive({ revision: 4, prefs: defaults });
  assert.equal(legacyReads, 0);
  assert.equal(changes, 1);
  assert.deepEqual(b.snapshot().prefs, expected);
  stop();
  b.receive({ revision: 6, prefs: defaults });
  assert.equal(changes, 1);
  assert.deepEqual(b.snapshot().prefs, defaults);
});

test('blocked browser storage is harmless; a failed write rolls back and reports failure', async () => {
  assert.deepEqual(preferences({ level: 'broken', seconds: -50, visible: [], colors: 'constructor' }), defaults);
  assert.deepEqual(preferences({ visible: ['disk', 'fake', 'cpu', 'cpu'] }).visible, ['cpu', 'disk']);
  const blocked = createPreferences(async () => { throw Error('offline'); }, () => { throw Error('no storage'); });
  blocked.receive({ revision: 0, prefs: defaults });
  const pending = blocked.update({ level: 'compact', seconds: 1 });
  assert.equal(blocked.snapshot().status, 'saving');
  assert.equal(blocked.snapshot().prefs.seconds, 1);
  await pending;
  assert.equal(blocked.snapshot().status, 'notSaved');
  assert.deepEqual(blocked.snapshot().prefs, defaults);
  blocked.receive(null);
  assert.equal(blocked.snapshot().ready, false);
  blocked.receive({ revision: 0, prefs: defaults });
  assert.equal(blocked.snapshot().ready, true);
});

test('battery is selectable independently, without overriding existing visible metrics', () => {
  const old = ['cpu', 'memory', 'gpu', 'disk', 'network'];
  assert.deepEqual(preferences({ visible: old }).visible, old);
  assert.deepEqual(defaults.visible, [...old, 'battery']);
  assert.deepEqual(preferences({ visible: ['battery'] }).visible, ['battery']);
  assert.deepEqual(preferences({ visible: ['battery', 'network'] }).visible, ['network', 'battery']);
  assert.equal(available('battery', { data: {} }), false);
  assert.equal(available('battery', { data: { battery: null } }), false);
  assert.equal(available('battery', { data: { battery: { percent: 0 } } }), true);
});

test('a stale host needs a reload, not a missing-battery warning; a fresh sample clears the hint', () => {
  const legacy = { cpu: 33, gpu: 0, warming: false };
  assert.equal(batteryIssue(undefined), null);
  assert.equal(batteryIssue(legacy), 'batteryReload');
  assert.equal(batteryIssue({ ...legacy, battery: null }), 'batteryUnreadable');
  for (const percent of [0, 100]) {
    assert.equal(batteryIssue({ ...legacy, battery: { percent } }), null);
  }
  for (const key of ['batteryReload', 'batteryReloadHint', 'batteryUnreadable']) {
    assert.ok(zh.ui[key] && en.ui[key]);
  }
});

test('network uses the upload row first, including zero, warm-up and unavailable readings', () => {
  assert.deepEqual(networkRates({ network: { down: 1250000, up: 0 } }), [
    { direction: 'up', text: '0 B/s' }, { direction: 'down', text: '1.3 MB/s' },
  ]);
  assert.deepEqual(networkRates({ warming: true }).map(row => row.text), ['…', '…']);
  assert.deepEqual(networkRates({ network: null }).map(row => row.text), ['—', '—']);
});

test('battery shows charge remaining and warns only on depletion, not high charge', () => {
  const battery = (percent, status = 'discharging', colors = 'normal') =>
    reading('battery', { battery: { percent, status } }, colors);
  assert.equal(battery(0).text, '0%');
  assert.equal(battery(5).warning, 'criticalBattery');
  assert.equal(battery(20).warning, 'lowBattery');
  assert.equal(battery(21).warning, null);
  assert.equal(battery(100, 'full').status, 'normal');
  assert.equal(battery(100, null).status, 'normal');
  assert.equal(battery(4, 'charging').warning, null);
  assert.equal(battery(4, 'charging').power, 'charging');
  assert.equal(battery(1, 'notCharging', 'off').status, 'neutral');
  assert.equal(battery(25, 'discharging', 'early').warning, 'lowBattery');
  assert.equal(reading('cpu', { cpu: 95 }, 'normal').warning, 'critical');
  assert.equal(reading('memory', { memory: { percent: 80, used: 8, total: 10 } }, 'normal').warning, 'high');
});

test('thresholds, units and localized labels support every display option', () => {
  assert.deepEqual(Object.keys(en.ui).sort(), Object.keys(zh.ui).sort());
  for (const key of [...metrics, 'keepMetric', 'charging', 'discharging', 'full', 'notCharging', 'lowBattery', 'criticalBattery']) {
    assert.ok(en.ui[key] && zh.ui[key]);
  }
  assert.equal(tone(79, 'normal'), 'normal');
  assert.equal(tone(80, 'normal'), 'high');
  assert.equal(tone(95, 'normal'), 'critical');
  assert.equal(tone(91, 'early'), 'critical');
  assert.equal(tone(97, 'late'), 'high');
  assert.equal(tone(100, 'off'), 'neutral');
  assert.equal(tone(null, 'normal'), 'neutral');
  assert.equal(capacityText({ used: 4 * 1024 ** 3, total: 8 * 1024 ** 3 }), '4.0 / 8.0 GiB');
  assert.equal(speed(0), '0 B/s');
  assert.equal(speed(1000), '1.0 KB/s');
  assert.equal(speed(1250000), '1.3 MB/s');
});

test('the tab row fits the screenshot width, and collapses detail before core readings', () => {
  const large = placement({ width: 2230, height: 50 }, views, true);
  assert.equal(large.tabs, true);
  assert.deepEqual(layout(large.width, 'detailed', metrics), { level: 'detailed', items: metrics });
  assert.deepEqual(layout(695, 'detailed', metrics), { level: 'standard', items: metrics });
  assert.deepEqual(layout(600, 'standard', metrics), { level: 'compact', items: metrics });
  assert.deepEqual(layout(550, 'standard', metrics), { level: 'mini', items: metrics });
  const noBattery = metrics.slice(0, 5);
  assert.deepEqual(layout(550, 'compact', noBattery), { level: 'compact', items: noBattery });
  assert.deepEqual(layout(600, 'standard', noBattery), { level: 'standard', items: noBattery });
  for (const width of [320, 360, 375, 390, 414, 720, 768, 844, 1024, 1920]) {
    const room = placement({ width, height: 50 }, views, true);
    assert.equal(room.tabs, true);
    assert.ok(room.width <= width - 182);
    for (const level of ['compact', 'standard', 'detailed']) {
      assert.deepEqual(layout(room.width, level, metrics).items.slice(0, 2), ['cpu', 'memory']);
    }
  }
  assert.deepEqual(layout(130, 'standard', ['network']), { items: ['network'], level: 'compact' });
  assert.deepEqual(layout(150, 'standard', ['gpu', 'disk']), { items: ['gpu', 'disk'], level: 'mini' });
});

test('the foldable fits all six readings in full portrait and landscape, and keeps the core pair beside a sidebar', () => {
  // 440 dpi; landscape also has the 154 physical pixel sidebar in the screenshot.
  const landscape = placement({ width: (2364 - 154) / 2.75, height: 50 }, views, true);
  const portrait = placement({ width: 1672 / 2.75, height: 50 }, views, true);
  const withSidebar = placement({ width: 401.3, height: 50.8 }, views, true);
  assert.equal(landscape.width, 607);
  assert.equal(portrait.width, 412);
  assert.equal(withSidebar.width, 211);
  for (const level of ['compact', 'standard', 'detailed']) {
    const keys = [...metrics];
    assert.deepEqual(layout(withSidebar.width, level, keys), { level: 'compact', items: ['cpu', 'memory'] });
    assert.deepEqual(layout(portrait.width, level, keys), { level: 'mini', items: metrics });
    assert.deepEqual(layout(landscape.width, level, keys), { level: 'compact', items: metrics });
    assert.deepEqual(keys, metrics);
  }
});

test('tight rows keep the selected pair even when labels need a second line', () => {
  for (const level of ['compact', 'standard', 'detailed']) {
    for (const width of [126, 128, 185]) {
      assert.deepEqual(layout(width, level, metrics), { level: 'mini', items: ['cpu', 'memory'] });
      assert.deepEqual(layout(width, level, ['gpu', 'disk', 'network']), { level: 'mini', items: ['gpu', 'disk'] });
    }
    assert.deepEqual(layout(200, level, metrics), { level: 'compact', items: ['cpu', 'memory'] });
    assert.deepEqual(layout(128, level, ['network']), { level: 'compact', items: ['network'] });
    assert.deepEqual(layout(185, level, ['network', 'battery']), { level: 'mini', items: ['network', 'battery'] });
    assert.deepEqual(layout(185, level, ['cpu', 'network']), { level: 'mini', items: ['cpu', 'network'] });
    assert.deepEqual(layout(126, level, ['battery']), { level: 'compact', items: ['battery'] });
  }
});

test('unchecking battery or network never hides another selected reading that fit', () => {
  const core = metrics.slice(0, 4);
  for (const level of ['compact', 'standard', 'detailed']) {
    for (const width of [248, 309, 310, 339, 340, 401, 402, 412]) {
      assert.ok(layout(width, level, [...core, 'battery']).items.includes('disk'));
      assert.deepEqual(layout(width, level, core).items, core);
      assert.ok(layout(width, level, metrics).items.includes('disk'));
    }
    assert.deepEqual(layout(310, level, [...core, 'battery']).items, [...core, 'battery']);
    assert.deepEqual(layout(340, level, metrics).items, [...core, 'network']);
    assert.deepEqual(layout(402, level, metrics).items, metrics);
  }
});

test('missing tab row, insufficient space or missing anchor stays within header utilities', () => {
  for (const [width, height, roster] of [[0, 0, views], [900, 24, views], [400, 50, [...views, 'a', 'b']],
    [400, 50, ['chat', 'other']], [400, 50, ['chat']], [200, 50, views], [800, 200, views]]) {
    const room = placement({ width, height }, roster, true);
    assert.equal(room.tabs, false);
    assert.deepEqual(layout(room.width, 'standard', metrics).items, ['cpu', 'memory']);
  }
});

// Test only the sampling controller, using a plain signal source and virtual
// time. The browser view is registered and checked independently in DSH.
test('frequency switches live without duplicates; hidden pages and unsubscribe stop polling', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const source = new EventTarget();
  let calls = 0;
  const feed = createFeed(async () => ({ warming: ++calls === 1, hasNetwork: true, gpu: 0 }), source, 2);
  const a = feed.subscribe(() => {}), b = feed.subscribe(() => {});
  const advance = async ms => { t.mock.timers.tick(ms); await Promise.resolve(); };
  await advance(0);
  assert.equal(calls, 1);
  assert.equal(feed.snapshot().hasGpu, true);
  await advance(450);
  assert.equal(calls, 2);
  for (const seconds of [2, 1, 3, 5]) {
    const old = calls;
    feed.setSeconds(seconds);
    await advance(seconds * 1000 - 1);
    assert.equal(calls, old);
    await advance(1);
    assert.equal(calls, old + 1);
  }
  a();
  source.hidden = true;
  source.dispatchEvent(new Event('visibilitychange'));
  const count = calls;
  await advance(60000);
  assert.equal(calls, count);
  source.hidden = false;
  source.dispatchEvent(new Event('visibilitychange'));
  await advance(0);
  assert.equal(calls, count + 1);
  b();
  await advance(60000);
  assert.equal(calls, count + 1);
});

test('an in-flight request is not multiplied on interval change or reused after cancellation', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const requests = [];
  const source = new EventTarget();
  const feed = createFeed(signal => new Promise((resolve, reject) => requests.push({ signal, resolve, reject })), source, 5);
  const release = feed.subscribe(() => {});
  feed.setSeconds(1);
  t.mock.timers.tick(2000);
  assert.equal(requests.length, 1);
  source.hidden = true;
  source.dispatchEvent(new Event('visibilitychange'));
  assert.ok(requests[0].signal.aborted);
  source.hidden = false;
  source.dispatchEvent(new Event('visibilitychange'));
  requests[0].resolve({ cpu: 99, warming: false });
  await Promise.resolve();
  assert.equal(feed.snapshot().data, undefined);
  requests[1].reject({ status: 403 });
  await Promise.resolve();
  assert.equal(feed.snapshot().message, 'denied');
  t.mock.timers.tick(30000);
  assert.equal(requests.length, 3);
  requests[2].resolve({ warming: false, cpu: 1 });
  await Promise.resolve();
  assert.equal(feed.snapshot().recovered, true);
  assert.equal(feed.snapshot().data.cpu, 1);
  release();
});
