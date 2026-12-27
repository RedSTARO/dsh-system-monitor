import test from 'node:test';
import assert from 'node:assert/strict';
import { appendSample, createDisclosure, createFeed, detailPosition, remainingText, usageTrend } from '../src/model.js';

test('brief passes stay closed and a pointer can cross from the bar into its preview', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const modes = [];
  const action = createDisclosure(mode => modes.push(mode));
  action.enter();
  t.mock.timers.tick(100);
  action.leave();
  t.mock.timers.tick(400);
  assert.deepEqual(modes, []);
  action.enter();
  t.mock.timers.tick(220);
  action.leave();
  t.mock.timers.tick(140);
  action.enter();
  t.mock.timers.tick(300);
  assert.deepEqual(modes, ['preview']);
  action.leave();
  t.mock.timers.tick(180);
  assert.deepEqual(modes, ['preview', 'closed']);
});

test('click pins an open preview, mouse exit does not dismiss it, and the second click closes it', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const modes = [];
  const action = createDisclosure(mode => modes.push(mode));
  action.enter();
  t.mock.timers.tick(240);
  action.toggle();
  action.leave();
  t.mock.timers.tick(5000);
  assert.deepEqual(modes, ['preview', 'pinned']);
  action.toggle();
  t.mock.timers.tick(500);
  assert.deepEqual(modes, ['preview', 'pinned', 'closed']);
});

test('direct tap, early click, focus, dismissal and disposal do not leave a deferred preview', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const modes = [];
  const action = createDisclosure(mode => modes.push(mode));
  action.toggle();
  action.dismiss();
  action.enter();
  action.toggle();
  t.mock.timers.tick(500);
  action.dismiss();
  action.focus();
  action.leave();
  t.mock.timers.tick(500);
  action.toggle();
  action.dismiss();
  action.enter();
  action.cancel();
  t.mock.timers.tick(500);
  assert.deepEqual(modes, ['pinned', 'closed', 'pinned', 'closed', 'preview', 'pinned', 'closed']);
});

test('card fits narrow and landscape viewports and stays reachable from either end of the bar', () => {
  for (const [width, height] of [[320, 720], [375, 812], [812, 375], [1280, 720], [2540, 1400]]) {
    const button = { top: 42, bottom: 72, left: Math.max(180, width - 760), right: width - 12 };
    for (const pointer of [button.left, button.right, null]) {
      const pos = detailPosition(button, { width, height }, pointer);
      assert.ok(pos.left >= 10 && pos.left + pos.width <= width - 10);
      assert.ok(pos.top > button.bottom && pos.top + pos.maxHeight <= height - 10);
      assert.ok(pos.left <= (pointer ?? button.right) && pos.left + pos.width >= (pointer ?? button.right));
      assert.equal(pos.top - pos.gap, button.bottom);
      assert.equal(pos.left + pos.bridgeLeft, Math.max(button.left, pos.left));
      assert.equal(pos.left + pos.width - pos.bridgeRight, Math.min(button.right, pos.left + pos.width));
    }
  }
  const above = detailPosition({ top: 510, bottom: 540, left: 30, right: 300 }, { width: 460, height: 600 });
  assert.equal(above.bottom, 96);
  assert.equal(above.top, undefined);
});

test('trends retain only the last minute and no capacity, network or device data', () => {
  let history;
  for (let i = 0; i <= 65; i++) {
    history = appendSample(history, { cpu: i === 1 ? 100 : i, gpu: 0, disk: {}, network: {} }, 1000 * i);
  }
  assert.equal(history.length, 61);
  assert.deepEqual(history[0], { time: 5000, cpu: 5, gpu: 0 });
  assert.equal(usageTrend(history, 'cpu').peak, 65);
  assert.equal(usageTrend(history, 'gpu').peak, 0);
  assert.ok(usageTrend(history, 'cpu').path.startsWith('M2.00 '));
  assert.ok(usageTrend(history, 'cpu').path.includes('L148.00 '));
  assert.equal(appendSample(history, { warming: true }, 66000).length, 1);
  assert.equal(appendSample(history, {}, 100).length, 1);
});

test('unavailable samples break the graph instead of faking idle periods', () => {
  const rows = [0, 10, null, 40, 50].map((cpu, i) => ({ cpu, time: 1000 * i }));
  assert.equal(usageTrend(rows.slice(0, 4), 'cpu').path, '');
  assert.equal(usageTrend(rows, 'cpu').path.match(/M/g).length, 2);
  assert.equal(usageTrend(rows, 'gpu').peak, null);
  assert.equal(remainingText({ total: 8 * 1024 ** 3, used: 7.5 * 1024 ** 3 }), '512 MiB');
  assert.equal(remainingText({ total: 300, used: 300 }), '0 B');
  assert.equal(remainingText({ total: 300, used: 295 }), '5 B');
});

test('one feed serves both detail and settings, clears the series on failure or hide and never persists it', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000 });
  const source = new EventTarget();
  let n = 0;
  const feed = createFeed(async () => {
    if (++n === 3) throw new Error('offline');
    return { cpu: n, gpu: 0, warming: false };
  }, source, 2);
  const bar = feed.subscribe(() => {}), settings = feed.subscribe(() => {});
  await Promise.resolve();
  t.mock.timers.tick(2000);
  await Promise.resolve();
  assert.equal(n, 2);
  assert.equal(feed.snapshot().history.length, 2);
  assert.equal(feed.snapshot().updated, 3000);
  t.mock.timers.tick(2000);
  await Promise.resolve();
  assert.equal(feed.snapshot().history, undefined);
  t.mock.timers.tick(5000);
  await Promise.resolve();
  assert.equal(feed.snapshot().history.length, 1);
  source.hidden = true;
  source.dispatchEvent(new Event('visibilitychange'));
  assert.equal(feed.snapshot().history, undefined);
  bar();
  settings();
});
