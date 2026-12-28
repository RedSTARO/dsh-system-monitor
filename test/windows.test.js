import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { createWindowsReader, windowsMetrics } from '../windows.js';
import { createSampler } from '../metrics.js';

test('Windows recognizes a system battery, AC, charging flags and sentinel values', () => {
  const power = (...battery) => windowsMetrics({ battery }).battery;
  assert.deepEqual(power(100, 1, 1), { percent: 100, status: 'full' });
  assert.deepEqual(power(80, 1, 1), { percent: 80, status: 'notCharging' });
  assert.deepEqual(power(5, 4 | 8, 1), { percent: 5, status: 'charging' });
  assert.deepEqual(power(0, 4, 0), { percent: 0, status: 'discharging' });
  assert.deepEqual(power(52, 0, 255), { percent: 52, status: null });
  for (const args of [[100, 128, 1], [90, 255, 1], [255, 1, 0], [-1, 1, 1], [null, 1, 1], []]) {
    assert.equal(power(...args), null);
  }
});

test('Windows retains true zero GPU utilization but not malformed or unavailable sensors', () => {
  for (const gpu of [0, 31, 100]) assert.equal(windowsMetrics({ gpu }).gpu, gpu);
  for (const gpu of [null, undefined, -1, NaN, '0', 101]) assert.equal(windowsMetrics({ gpu }).gpu, null);
  assert.equal(windowsMetrics({ net: [null, [null, 0, 0], ['a', 1, -1], ['b', NaN, 1]] }).net, null);
});

test('Windows network uses the worker clock, not response time; never publishes IDs or stale deltas', async () => {
  let time = 0, data;
  const sample = createSampler(async () => ({ cpu: null, memory: null, disk: null, ...data }), () => time);
  const tick = (dt, net, extra = 1200) => {
    time += extra;
    data = windowsMetrics({ time: dt, net, gpu: 0 });
    return sample();
  };
  assert.equal((await tick(100, [['nic-A', 20, 30]])).network, null);
  const s = await tick(2100, [['nic-A', 220, 70], ['nic-B', 500000, 500000]]);
  assert.deepEqual(s.network, { down: 100, up: 20 });
  assert.ok(!JSON.stringify(s).includes('nic-'));
  assert.equal((await tick(3500, [['nic-A', 0, 0]])).network, null);
  assert.equal((await tick(4700, [])).hasNetwork, false);
  assert.equal((await tick(6000, [['nic-A', 10, 20]])).network, null);
  assert.equal((await tick(17500, [['nic-A', 110, 120]], 11500)).network, null);
  assert.equal((await tick(100, [['nic-A', 130, 160]])).network, null);
  assert.deepEqual((await tick(1100, [['nic-A', 130, 160]])).network, { down: 0, up: 0 });
});

function fakeChild() {
  const child = new EventEmitter();
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.kill = () => { child.killed = true; child.emit('close'); };
  return child;
}

test('the reader shares a worker, accepts partial records and stops on idle or unload', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const children = [];
  const reader = createWindowsReader(() => { const c = fakeChild(); children.push(c); return c; });
  const a = reader.read(), b = reader.read();
  const [child] = children;
  assert.equal(child.stdin.read().toString(), 'sample\n');
  child.stdout.write('{"time":100,"gpu":');
  child.stdout.write('22}\r\n');
  assert.equal((await a).gpu, 22);
  assert.equal(await a, await b);
  t.mock.timers.tick(14999);
  assert.equal(child.stdin.writableEnded, false);
  t.mock.timers.tick(1);
  assert.equal(child.stdin.writableEnded, true);
  t.mock.timers.tick(750);
  assert.equal(child.killed, true);
  const next = reader.read();
  assert.equal(children.length, 2);
  reader.dispose();
  assert.equal(await next, null);
  assert.equal(children[1].stdin.writableEnded, true);
  children[1].emit('close');
  assert.equal(await reader.read(), null);
});

test('a slow start is bounded and does not duplicate work; failed reads back off', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 0 });
  let starts = 0, child;
  const reader = createWindowsReader(() => { starts++; return child = fakeChild(); }, Date.now);
  const slow = reader.read();
  t.mock.timers.tick(1200);
  assert.equal(await slow, null);
  const again = reader.read();
  assert.equal(starts, 1);
  assert.equal(child.stdin.read().toString(), 'sample\n');
  child.stdout.write('{"time":1300,"gpu":0}\n');
  assert.equal((await again).gpu, 0);
  const broken = reader.read();
  child.stdout.write('not JSON\n');
  assert.equal(await broken, null);
  assert.equal(await reader.read(), null);
  assert.equal(starts, 1);
  t.mock.timers.tick(30001);
  const retry = reader.read();
  assert.equal(starts, 2);
  child.emit('error', new Error('helper failed'));
  assert.equal(await retry, null);
  reader.dispose();
});

test('missing Windows PowerShell does not break the common sampler', async () => {
  const reader = createWindowsReader(() => { throw new Error('unavailable'); });
  const sample = createSampler(async () => ({ cpu: null, disk: null, memory: { percent: 55 },
    net: null, gpu: null, battery: null, ...await reader.read() }));
  const s = await sample();
  assert.equal(s.memory.percent, 55);
  assert.equal(s.gpu, null);
  assert.equal(s.battery, null);
  assert.equal(s.hasNetwork, false);
  reader.dispose();
});
