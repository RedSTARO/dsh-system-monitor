import { readdir, readFile, statfs } from 'node:fs/promises';
import { cpus, freemem, totalmem } from 'node:os';
import { createBsdReader } from './bsd.js';
import { createWindowsReader } from './windows.js';

const text = path => readFile(path, 'utf8').catch(() => null);

export function cpuTimes(stat) {
  // guest/guest_nice are already included in user/nice. I/O wait isn't busy CPU.
  const fields = stat?.match(/^cpu\s+([^\n]+)/)?.[1].trim().split(/\s+/).slice(0, 8).map(Number);
  if (!fields || fields.length < 4 || !fields.every(n => Number.isFinite(n) && n >= 0)) return null;
  return { total: fields.reduce((a, b) => a + b), idle: fields[3] + (fields[4] ?? 0) };
}

function osTimes(platform) {
  const cores = cpus();
  if (!cores.length) return null;
  let idle = 0, total = 0;
  for (const { times: t } of cores) {
    idle += t.idle;
    // Windows reports interrupt time as part of kernel (sys) time already.
    total += t.idle + t.user + t.nice + t.sys + (platform === 'win32' ? 0 : t.irq);
  }
  return { total, idle };
}

export function cpuPercent(before, after) {
  if (!before || !after || before.source !== after.source) return null;
  const total = after.total - before.total;
  const idle = after.idle - before.idle;
  if (!(total > 0 && idle >= 0 && idle <= total)) return null;
  return Math.round(100 * (total - idle) / total);
}

export function capacity(total, free) {
  if (!Number.isFinite(total) || !Number.isFinite(free) || total <= 0 || free < 0 || free > total) return null;
  return { used: total - free, total, percent: Math.round(100 * (total - free) / total) };
}

export function memoryInfo(info) {
  // MemAvailable includes reclaimable cache. Counting it as used overstates pressure.
  const total = Number(info?.match(/^MemTotal:\s+(\d+)\s+kB/m)?.[1]);
  const available = Number(info?.match(/^MemAvailable:\s+(\d+)\s+kB/m)?.[1]);
  return capacity(total * 1024, available * 1024);
}

// Avoid double counting loopback, common tunnels, container bridges and the
// Android modem's aggregate interface alongside its rmnet_data channels.
const virtual = /^(?:lo$|dummy|ifb|tun|tap|wg\d|tailscale|veth|docker|br-|virbr|gre|erspan|sit\d|ip6?tnl|ip6?_vti|ip6gre|rmnet_ipa|r_rmnet)/;

export function networkCounters(dev) {
  if (!dev) return null;
  const counters = new Map();
  for (const line of dev.split('\n')) {
    const match = line.match(/^\s*([^:\s]+):\s*(.*)$/);
    if (!match || virtual.test(match[1])) continue;
    const fields = match[2].split(/\s+/);
    const rx = Number(fields[0]), tx = Number(fields[8]);
    if ([rx, tx].every(n => Number.isSafeInteger(n) && n >= 0)) counters.set(match[1], { rx, tx });
  }
  return counters.size ? counters : null;
}

export function networkRate(before, after, seconds) {
  if (!before || !after || !(seconds > 0)) return null;
  let down = 0, up = 0, matched = false;
  for (const [name, current] of after) {
    const old = before.get(name);
    if (!old || current.rx < old.rx || current.tx < old.tx) continue;
    matched = true;
    down += current.rx - old.rx;
    up += current.tx - old.tx;
  }
  return matched ? { down: Math.round(down / seconds), up: Math.round(up / seconds) } : null;
}

export function gpuPercent(raw) {
  const n = Number(raw?.match(/^\s*(\d+(?:\.\d+)?)\s*%?\s*$/)?.[1]);
  return n >= 0 && n <= 100 ? Math.round(n) : null;
}

async function readGpu() {
  // Percentage sensors only: do not reset the driver's accumulated time counters.
  for (const path of ['/sys/class/kgsl/kgsl-3d0/gpu_busy_percentage', '/sys/class/drm/card0/device/gpu_busy_percent']) {
    const percent = gpuPercent(await text(path));
    if (percent !== null) return percent;
  }
  return null;
}

const batteryStates = new Map([
  ['Charging', 'charging'], ['Discharging', 'discharging'], ['Full', 'full'], ['Not charging', 'notCharging'],
]);

export async function readBattery(directory = '/sys/class/power_supply') {
  // Names vary (battery, BAT0, ...). Ignore accessory batteries and empty bays.
  const devices = await readdir(directory).catch(() => []);
  for (const device of devices.sort()) {
    const field = name => text(`${directory}/${device}/${name}`).then(raw => raw?.trim());
    if (await field('type') !== 'Battery') continue;
    const [scope, present, level, status] = await Promise.all(['scope', 'present', 'capacity', 'status'].map(field));
    if (scope === 'Device' || present === '0' || !/^\d+$/.test(level) || Number(level) > 100) continue;
    return { percent: Number(level), status: batteryStates.get(status) ?? null };
  }
  return null;
}

export async function readHost(reader, platform = process.platform) {
  const linux = platform === 'linux' || platform === 'android';
  const root = platform === 'win32' ? `${process.env.SystemDrive || 'C:'}\\` : '/';
  const [stat, mem, dev, gpu, disk, battery, extra] = await Promise.all([
    linux ? text('/proc/stat') : null,
    linux ? text('/proc/meminfo') : null,
    linux ? text('/proc/net/dev') : null,
    linux ? readGpu() : null,
    statfs(root).then(s => capacity(s.blocks * s.bsize, s.bfree * s.bsize)).catch(() => null),
    linux ? readBattery() : null,
    reader?.read(),
  ]);
  let cpu = cpuTimes(stat);
  let memory = memoryInfo(mem);
  if (cpu) cpu.source = 'proc';
  else {
    try { cpu = osTimes(platform); } catch { /* CPU data unavailable. */ }
  }
  if (!memory) {
    try { memory = capacity(totalmem(), freemem()); } catch { /* Memory data unavailable. */ }
  }
  return { cpu, memory, disk, gpu, battery, net: networkCounters(dev), ...extra };
}

// Share one baseline across tabs. Use actual elapsed time, never the requested
// refresh interval. A long pause (background tab, sleep) needs a fresh baseline.
export function createSampler(read, now = () => performance.now()) {
  let reader;
  if (!read) {
    reader = process.platform === 'win32' ? createWindowsReader() : createBsdReader(process.platform);
    read = () => readHost(reader);
  }
  let last, cached, pending;
  async function measure() {
    const data = await read();
    const time = now();
    const elapsed = last ? time - last.time : Infinity;
    const previous = elapsed > 0 && elapsed < 10_000 ? last : null;
    const netTime = data.netTime ?? time;
    const netElapsed = previous ? netTime - previous.netTime : Infinity;
    cached = {
      cpu: cpuPercent(previous?.cpu, data.cpu), memory: data.memory, disk: data.disk, gpu: data.gpu,
      battery: data.battery ?? null,
      network: netElapsed < 10_000 ? networkRate(previous?.net, data.net, netElapsed / 1000) : null,
      hasNetwork: data.net !== null,
      warming: !previous && Boolean(data.cpu || data.net),
    };
    last = { time, cpu: data.cpu, net: data.net, netTime };
    return cached;
  }
  function sample() {
    if (pending) return pending;
    if (last && now() - last.time < (cached.warming ? 300 : 1000)) return Promise.resolve(cached);
    pending = measure().finally(() => { pending = undefined; });
    return pending;
  }
  sample.dispose = () => reader?.dispose();
  return sample;
}
