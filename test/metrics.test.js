import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { apply, inject } from '../index.js';
import { capacity, cpuPercent, cpuTimes, createSampler, gpuPercent, memoryInfo,
  networkCounters, networkRate, readBattery } from '../metrics.js';

test('CPU uses only the aggregate row, counts idle + iowait once, excludes guest fields', () => {
  const a = cpuTimes('cpu  100 5 23 40 6 1 1 0 8 2\ncpu0  100 0 0 0 0 0 0 0');
  const b = cpuTimes('cpu  110 7 28 110 16 2 2 1 10 3\ncpu0  200 0 0 0 0 0 0 0');
  assert.deepEqual(a, { total: 176, idle: 46 });
  assert.equal(cpuPercent(a, b), 20);
  assert.equal(cpuPercent(a, { total: 276, idle: 146 }), 0);
  assert.equal(cpuPercent(a, { total: 276, idle: 46 }), 100);
});

test('missing, reset, stalled or incompatible counters do not report a fake zero', () => {
  const a = cpuTimes('cpu 10 20 30 40');
  for (const raw of [null, '', 'cpu0 1 1 1 1', 'cpu 1 2', 'cpu 1 2 3 -1', 'cpu 1 a 3 4']) {
    assert.equal(cpuTimes(raw), null);
  }
  for (const b of [null, a, { total: 10, idle: 1 }, { total: 110, idle: 55 },
    { total: 500, idle: 50, source: 'proc' }]) assert.equal(cpuPercent(a, b), null);
});

test('memory uses available rather than unused RAM and converts KiB to bytes', () => {
  const input = 'MemTotal:  16000 kB\nMemFree:    200 kB\nMemAvailable:  6000 kB\nSwapFree: 8000 kB';
  assert.deepEqual(memoryInfo(input), { used: 10240000, total: 16384000, percent: 63 });
  assert.equal(memoryInfo('MemTotal: 10 kB'), null);
  for (const args of [[0, 0], [100, 120], [100, -1], [Infinity, 1], [50, NaN]]) {
    assert.equal(capacity(...args), null);
  }
  assert.equal(capacity(500, 0).percent, 100);
  assert.equal(capacity(500, 500).percent, 0);
});

test('Adreno and DRM sensors accept a real idle 0% but not missing values', () => {
  assert.equal(gpuPercent('9 %\n'), 9);
  assert.equal(gpuPercent('   0\n'), 0);
  assert.equal(gpuPercent('100%'), 100);
  for (const raw of [null, '', '   ', '0 0', '101', '-1', 'NaN']) assert.equal(gpuPercent(raw), null);
});

test('only a present system battery with a valid percentage is reported', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-monitor-power-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  async function supply(name, fields) {
    const path = join(dir, name);
    await mkdir(path, { recursive: true });
    for (const [key, value] of Object.entries(fields)) await writeFile(join(path, key), `${value}\n`);
  }
  assert.equal(await readBattery(join(dir, 'missing')), null);
  await supply('AC', { type: 'Mains', capacity: 100 });
  await supply('Accessory', { type: 'Battery', scope: 'Device', capacity: 42 });
  await supply('BAT0', { type: 'Battery', present: 0, capacity: 0 });
  await supply('battery', { type: 'Battery' });
  assert.equal(await readBattery(dir), null);
  for (const capacity of ['', ' ', 'NaN', '101', '-1', '12%', '1.5']) {
    await supply('battery', { capacity });
    assert.equal(await readBattery(dir), null);
  }
  await supply('battery', { capacity: 0 });
  assert.deepEqual(await readBattery(dir), { percent: 0, status: null });
  for (const [status, expected] of [['Charging', 'charging'], ['Discharging', 'discharging'],
    ['Not charging', 'notCharging'], ['Full', 'full'], ['Unknown', null]]) {
    await supply('BAT0', { scope: 'System', present: 1, capacity: 100, status });
    assert.deepEqual(await readBattery(dir), { percent: 100, status: expected });
  }
});

function net(name, rx, tx) {
  return ` ${name}: ${rx} 0 0 0 0 0 0 0 ${tx} 0 0 0 0 0 0 0\n`;
}

test('network uses independent interface deltas, actual interval, and no loopback/tunnel traffic', () => {
  const a = networkCounters(net('wlan0', 100, 200) + net('rmnet_data0', 0, 0) + net('tun0', 80, 120) + net('lo', 30, 30));
  const b = networkCounters(net('wlan0', 250, 250) + net('rmnet_data0', 100, 0) + net('tun0', 800, 1500)
    + net('lo', 500, 500) + net('eth1', 99999999, 0));
  assert.deepEqual(networkRate(a, b, 2.5), { down: 100, up: 20 });
  assert.deepEqual(networkRate(a, a, 2), { down: 0, up: 0 });
  assert.equal(networkRate(b, a, 1), null);
  assert.equal(networkRate(a, b, 0), null);
  assert.equal(networkCounters(net('docker0', 1, 1) + net('rmnet_ipa0', 2, 2) + 'eth0: bad'), null);
});

test('one measurement serves concurrent tabs, warm-up and resume do not reuse stale rates', async () => {
  let time = 0, reads = 0;
  const sample = createSampler(async () => {
    ++reads;
    return { cpu: { total: time, idle: time * .75 }, memory: capacity(10, 6), disk: null,
      net: networkCounters(net('eth0', time * 2, time)), gpu: 0,
      battery: time < 30000 ? { percent: 80, status: 'discharging' } : null };
  }, () => time);
  const [a, b] = await Promise.all([sample(), sample()]);
  assert.equal(reads, 1);
  assert.equal(a, b);
  assert.equal(a.cpu, null);
  assert.equal(a.network, null);
  assert.deepEqual(a.battery, { percent: 80, status: 'discharging' });
  assert.equal(a.warming, true);
  time = 450;
  const c = await sample();
  assert.equal(c.cpu, 25);
  assert.deepEqual(c.network, { down: 2000, up: 1000 });
  assert.equal(c.warming, false);
  time = 650;
  assert.equal(await sample(), c);
  assert.equal(reads, 2);
  time = 30000;
  const resumed = await sample();
  assert.equal(resumed.warming, true);
  assert.equal(resumed.cpu, null);
  assert.equal(resumed.network, null);
  assert.equal(resumed.battery, null);
  assert.equal(resumed.gpu, 0);
  assert.equal(resumed.memory.percent, 40);
});

test('failed reads are not cached as a permanent rejection', async () => {
  let fail = true;
  const sample = createSampler(async () => {
    if (fail) throw new Error('read');
    return { cpu: null, net: null, memory: null, disk: capacity(2, 1), gpu: null };
  });
  await assert.rejects(sample(), /read/);
  fail = false;
  assert.deepEqual(await sample(), { cpu: null, memory: null, disk: { used: 1, total: 2, percent: 50 },
    network: null, battery: null, gpu: null, hasNetwork: false, warming: false });
});

test('the read-only route returns aggregate data and display settings without caching either', async t => {
  assert.deepEqual(inject, ['connection', 'storageDomain', 'profileContext']);
  const routes = new Map(), effects = [];
  let closed = false;
  const unload = () => Promise.all(effects.splice(0).map(dispose => dispose()));
  t.after(unload);
  await apply({
    effect(setup) { effects.push(setup()); },
    profileContext: { name: 'test' },
    storageDomain: { open: async spec => ({ global: { get: () => spec.global.initial }, close() { closed = true; } }) },
    connection: { fetch: { register(r) { routes.set(r.path, r); return async () => routes.delete(r.path); } } },
  });
  const route = routes.get('/api/local-system-monitor');
  const save = routes.get('/api/local-system-monitor/preferences');
  assert.deepEqual(save.methods, ['POST']);
  assert.equal(route.path, '/api/local-system-monitor');
  assert.deepEqual(route.methods, ['GET']);
  const response = await route.fetch();
  assert.equal(response.status, 200);
  assert.match(response.headers.get('Cache-Control'), /no-store/);
  const data = await response.json();
  assert.deepEqual(Object.keys(data).sort(), ['battery', 'cpu', 'disk', 'display', 'gpu', 'hasNetwork', 'memory', 'network', 'warming']);
  assert.equal(data.display.revision, 0);
  assert.equal(data.display.prefs.seconds, 2);
  if (data.battery) assert.deepEqual(Object.keys(data.battery).sort(), ['percent', 'status']);
  assert.equal(data.cpu, null);
  assert.equal(data.network, null);
  for (const size of [data.disk, data.memory]) {
    if (size) assert.deepEqual(Object.keys(size).sort(), ['percent', 'total', 'used']);
  }
  const late = route.fetch();
  await unload();
  assert.equal(routes.size, 0);
  assert.equal(closed, true);
  assert.equal((await late).status, 503);
  assert.equal((await route.fetch()).status, 503);
  assert.equal((await save.fetch()).status, 503);
});

test('unloading during storage initialization closes the late handle without publishing routes', async () => {
  const opening = Promise.withResolvers();
  let unload, closed = 0;
  const mounting = apply({
    effect(setup) { unload = setup(); },
    profileContext: { name: 'test' },
    storageDomain: { open: () => opening.promise },
    connection: { fetch: { register: assert.fail } },
  });
  await unload();
  opening.resolve({ async close() { closed++; } });
  await mounting;
  assert.equal(closed, 1);
});
