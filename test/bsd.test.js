import test from 'node:test';
import assert from 'node:assert/strict';
import { createBsdReader, macBattery, macGpu, netstatCounters } from '../bsd.js';
import { createSampler, readHost } from '../metrics.js';

const header = 'Name Mtu Network Address Ipkts Ierrs Ibytes Opkts Oerrs Obytes Coll';
const link = (name, rx, tx) => `${name} 1500 <Link#4> 00:00:00:00:00:01 30 0 ${rx} 12 0 ${tx} 0`;
const battery = (value, state) => `Now drawing from 'AC Power'\n -InternalBattery-0 (id=43)\t${value}%; ${state}; (no estimate) present: true`;
const accelerator = value => `    | "PerformanceStatistics" = {"Renderer Utilization %"=88,"Device Utilization %"=${value}}`;

test('macOS counts each link once and excludes down, tunnel, loopback, and auxiliary interfaces', () => {
  const raw = [header, link('en0', 120, 40), 'en0 1500 192.0.2 192.0.2.1 30 - 999 12 - 999 -',
    'en5 1500 <Link#8> 3 0 700 5 0 900 0', link('en6', 0, 0),
    ...['en1*', 'lo0', 'utun0', 'awdl0', 'llw0', 'bridge0', 'anpi0', 'vmenet0', 'p2p0', 'gif0'].map(n => link(n, 99, 99)),
    ...[-1, '2M', 1.5, '-', Number.MAX_SAFE_INTEGER + 1].map(n => link('en2', n, 123))].join('\n');
  assert.deepEqual(netstatCounters(raw, 'darwin'), new Map([
    ['en0', { rx: 120, tx: 40 }], ['en5', { rx: 700, tx: 900 }], ['en6', { rx: 0, tx: 0 }],
  ]));
  for (const raw of ['', null, header, header + '\n' + link('lo0', 3, 5), header + '\n' + link('en3', 0, '-'),
    'Name Mtu Network Address Ipkts Opkts\nen1 1500 <Link#4> 00:01 4 5']) {
    assert.equal(netstatCounters(raw, 'darwin'), null);
  }
});

test('macOS battery ignores UPSs, stopped polling and malformed levels; preserves a real empty battery', () => {
  for (const [state, status] of [['AC attached; not charging', 'notCharging'], ['finishing charge', 'charging'],
    ['charged', 'full'], ['charging', 'charging'], ['discharging', 'discharging'], ['unknown', null]]) {
    assert.deepEqual(macBattery(battery(50, state)), { percent: 50, status });
  }
  const ups = ' -UPS (id=429) 80%; charged present: true';
  assert.deepEqual(macBattery(`${ups}\n -InternalBattery-0 0%; discharging`), { percent: 0, status: 'discharging' });
  for (const value of [null, '', ups, 'Now drawing from \'AC Power\'', battery(0, 'charging').replace('true', 'false'),
    '* Battery Polling is Stopped\n' + battery(20, 'charged'), ...['', -1, 101, 255, 1.2, '?'].map(n => battery(n, 'charging'))]) {
    assert.equal(macBattery(value), null);
  }
});

test('macOS GPU uses only explicit device utilization percentages and reports the busiest adapter', () => {
  assert.equal(macGpu(accelerator(0)), 0);
  assert.equal(macGpu(`${accelerator(75.7)}\n${accelerator(20)}`), 76);
  for (const raw of [null, '', '"Device Utilization %"=100,', '"PerformanceStatistics" = {"GPU Core Utilization"=0}',
    ...['', 'bad', '0xff', 101, -2, '1e9'].map(accelerator)]) assert.equal(macGpu(raw), null);
});

test('macOS probes use fixed system paths, independent failure backoff and the network clock, not the slower GPU clock', async () => {
  let now = 0, received = 0, gpuDelay = 0;
  const commands = [];
  const reader = createBsdReader('darwin', async (path, args, options) => {
    commands.push([path, ...args]);
    assert.equal(options.shell, false);
    assert.deepEqual(options.env, { LC_ALL: 'C' });
    assert.ok(options.timeout > 0 && options.timeout <= 1200 && options.maxBuffer > 0);
    if (path.endsWith('netstat')) return { stdout: `${header}\n${link('en0', received, 42)}` };
    if (path.endsWith('pmset')) throw new Error('permission denied');
    await Promise.resolve();
    now += gpuDelay;
    return { stdout: accelerator(0) };
  }, () => now);
  const sample = createSampler(() => readHost(reader, 'darwin'), () => now);
  const [start, shared] = await Promise.all([sample(), sample()]);
  assert.equal(start, shared);
  assert.deepEqual(commands, [
    ['/usr/sbin/netstat', '-ibn'], ['/usr/bin/pmset', '-g', 'batt'],
    ['/usr/sbin/ioreg', '-r', '-c', 'IOAccelerator', '-d', '1', '-w', '0'],
  ]);
  assert.equal(start.network, null);
  assert.equal(start.hasNetwork, true);
  assert.equal(start.battery, null);
  assert.equal(start.gpu, 0);
  now = 2000; received = 800; gpuDelay = 500;
  const data = await sample();
  assert.deepEqual(data.network, { down: 400, up: 0 });
  assert.equal(commands.length, 5);
  assert.doesNotMatch(JSON.stringify(data), /en0|00:00:00|netTime|permission/);
  now = 32000;
  assert.equal((await sample()).network, null);
  assert.equal(commands.length, 8);
  reader.dispose();
});

test('missing macOS network and GPU tools neither hide the battery nor leak a stale counter after recovery', async () => {
  let now = 0;
  const reader = createBsdReader('darwin', async path => {
    if (path.endsWith('pmset')) return { stdout: battery(61, 'AC attached; not charging') };
    if (path.endsWith('ioreg') || now === 1100) throw new Error('not available');
    return { stdout: `${header}\n${link('en0', now, now)}` };
  }, () => now);
  const sample = createSampler(() => reader.read(), () => now);
  assert.equal((await sample()).hasNetwork, true);
  now = 1100;
  const degraded = await sample();
  assert.equal(degraded.hasNetwork, false);
  assert.equal(degraded.network, null);
  assert.equal(degraded.gpu, null);
  assert.deepEqual(degraded.battery, { percent: 61, status: 'notCharging' });
  now = 31000;
  assert.equal((await sample()).hasNetwork, false);
  now = 32000;
  assert.equal((await sample()).network, null);
  now = 33000;
  assert.deepEqual((await sample()).network, { down: 1000, up: 1000 });
  reader.dispose();
});

test('disposing a mounted BSD reader aborts in-flight programs and does not restart them', async () => {
  let runs = 0;
  const reader = createBsdReader('darwin', (path, args, { signal }) => new Promise((resolve, reject) => {
    ++runs;
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  }));
  const result = reader.read();
  reader.dispose();
  assert.equal(await result, null);
  assert.equal(await reader.read(), null);
  assert.equal(runs, 3);
});

test('BSD variants use their own byte columns and power state semantics', async () => {
  const free = 'Name Mtu Network Address Ipkts Ierrs Idrop Ibytes Opkts Oerrs Obytes Coll\nem0 1500 <Link#1> 00:01 20 0 3 90 30 0 10 0';
  const open = 'Name Mtu Network Address Ibytes Obytes\nem0 1500 <Link> 00:01 90 10';
  const net = 'Name Mtu Network Address Ibytes Obytes\nem0 1500 192.0.2 192.0.2.1 90 10\nem0 1500 192.0.2 192.0.2.2 90 10';
  for (const [platform, raw, power, battery] of [
    ['freebsd', free, '12\n5\n', { percent: 12, status: 'discharging' }],
    ['freebsd', free, '0\n2\n', { percent: 0, status: 'charging' }],
    ['freebsd', free, '0\n7\n', null], ['freebsd', free, '-1\n0\n', null],
    ['openbsd', open, '3\n27\n1\n', { percent: 27, status: 'charging' }],
    ['openbsd', open, '1\n20\n0\n', { percent: 20, status: 'discharging' }],
    ['openbsd', open, '4\n0\n1\n', null], ['openbsd', open, '255\n0\n0\n', null],
    ['netbsd', net, '', null],
  ]) {
    const reader = createBsdReader(platform, async path => ({ stdout: path === '/usr/bin/netstat' ? raw : power }));
    const data = await reader.read();
    assert.deepEqual(data.net, new Map([['em0', { rx: 90, tx: 10 }]]));
    assert.equal(data.gpu, null);
    assert.deepEqual(data.battery, battery);
    reader.dispose();
  }
});

test('unknown platforms and unavailable BSD programs retain common host readings without guessing sensors', async () => {
  for (const name of ['linux', 'android', 'win32', 'other']) assert.equal(createBsdReader(name), null);
  const denied = createBsdReader('darwin', async () => { throw new Error('missing'); });
  for (const [reader, platform] of [[null, 'other'], [denied, 'darwin']]) {
    const data = await readHost(reader, platform);
    assert.ok(data.cpu?.total > 0 && data.memory?.total > 0 && data.disk?.total > 0);
    assert.equal(data.net, null);
    assert.equal(data.battery, null);
    assert.equal(data.gpu, null);
  }
  denied.dispose();
});
