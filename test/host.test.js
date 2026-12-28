import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import * as monitor from '../index.js';
import { defaults } from '../src/display.js';

// Desktop: run this file directly with DSH_NODE_EXECUTABLE and ELECTRON_RUN_AS_NODE=1.
const install = process.env.DSH_INSTALL_DIR;
const skip = !install || (install.includes('app.asar') && !process.versions.electron);
test('DSH: profile persistence, owner-only writes, second client, reload, restart and reset',
  { skip: skip && 'Needs the DSH runtime', timeout: 30000 }, async t => {
    const require = createRequire(join(install, 'package.json'));
    const { Context } = require('@deepseek-ai/cordis');
    const base = await realpath(tmpdir());
    const root = await mkdtemp(join(base, 'dsh-monitor-test-'));
    t.after(async () => {
      assert.equal(await realpath(root), root);
      assert.equal(dirname(root), base);
      assert.match(basename(root), /^dsh-monitor-test-[a-zA-Z0-9]{6}$/);
      await rm(root, { recursive: true });
    });
    async function withHost(profile, run) {
      const ctx = new Context();
      try {
        ctx.provide('profileContext', { name: profile });
        for (const [name, config] of [['storage', {}], ['storage-json', { root }],
          ['storage-domain', { backend: 'json' }], ['client-connection', {}]]) {
          const plugin = require(`@deepseek-ai/dsh-${name}`);
          await ctx.plugin(plugin.default ?? plugin, config);
        }
        const connection = ctx.get('connection');
        const handler = connection.createSharedFetchHandler('/api');
        const peer = kind => connection.createPeer({ principal: { kind } });
        const owner = peer('owner'), other = peer('owner'), guest = peer('guest');
        const url = 'http://localhost/api/local-system-monitor';
        const get = (who = owner) => handler.fetch(new Request(url), who);
        const write = (revision, patch, who = owner) => handler.fetch(new Request(`${url}/preferences`, {
          method: 'POST', headers: { 'Content-Type': 'application/json', 'X-DSH-Monitor': '1' },
          body: JSON.stringify({ revision, patch }),
        }), who);
        const plugin = await ctx.plugin(monitor);
        if (plugin.error) throw plugin.error;
        await run({ get, write, other, guest, plugin, ctx });
      } finally { await ctx.fiber.dispose(); }
    }
    const prefs = { seconds: 3, colors: 'late', level: 'compact', visible: ['cpu', 'network'] };
    await withHost('test', async ({ get, write, other, guest, plugin, ctx }) => {
      assert.equal((await get(guest)).status, 403);
      assert.equal((await write(0, prefs, guest)).status, 403);
      const sample = await get(ctx.get('connection').browserPeer);
      assert.equal(sample.status, 200);
      const initial = await sample.json();
      assert.ok(Object.hasOwn(initial, 'battery'));
      assert.deepEqual(initial.display, { revision: 0, prefs: defaults });
      assert.equal((await write(0, prefs)).status, 200);
      assert.equal((await write(0, defaults, other)).status, 409);
      assert.deepEqual((await (await get(other)).json()).display, { revision: 1, prefs });
      await delay(500);
      const data = await (await get()).json();
      assert.ok(data.memory && data.disk && data.cpu != null);
      assert.deepEqual(data.display, { revision: 1, prefs });
      await plugin.dispose();
      assert.equal((await get()).status, 404);
      assert.equal((await write(1, defaults)).status, 404);
      await ctx.plugin(monitor);
      assert.deepEqual((await (await get()).json()).display.prefs, prefs);
    });
    const stored = JSON.parse(await readFile(join(root, 'dsh_system_monitor_test.json'), 'utf8'));
    assert.deepEqual(stored.global, { revision: 1, prefs });
    await withHost('other', async ({ get }) => {
      assert.equal((await (await get()).json()).display.revision, 0);
    });
    await withHost('test', async ({ get, write }) => {
      assert.deepEqual((await (await get()).json()).display, { revision: 1, prefs });
      assert.equal((await write(1, defaults)).status, 200);
    });
    await withHost('test', async ({ get }) => {
      assert.deepEqual((await (await get()).json()).display, { revision: 2, prefs: defaults });
    });
  });
