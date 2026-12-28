import { spawn } from 'node:child_process';
import { win32 } from 'node:path';
import { fileURLToPath } from 'node:url';

const command = [
  "$ErrorActionPreference = 'Stop'",
  'Add-Type -LiteralPath $env:DSH_MONITOR_SOURCE -ReferencedAssemblies System.dll,System.Web.Extensions.dll',
  '[DshWindowsMonitor]::Run()',
].join('; ');

function startHelper() {
  const root = process.env.SystemRoot || 'C:\\Windows';
  const system = win32.join(root, 'System32');
  const exe = win32.join(system, 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  // Use a fixed command and a literal path. Do not inherit host credentials.
  return spawn(exe, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', command], {
    windowsHide: true, cwd: system, stdio: ['pipe', 'pipe', 'ignore'],
    env: {
      SystemRoot: root, windir: root, PATH: `${system};${root}`, TEMP: process.env.TEMP, TMP: process.env.TMP,
      DSH_MONITOR_SOURCE: fileURLToPath(new URL('./windows.cs', import.meta.url)),
    },
  });
}

function batteryInfo(raw) {
  if (!Array.isArray(raw)) return null;
  const [percent, flags, ac] = raw;
  // SYSTEM_POWER_STATUS: 255 means unknown, 128 means no system battery.
  if (!Number.isInteger(percent) || percent < 0 || percent > 100 ||
      !Number.isInteger(flags) || flags < 0 || flags >= 128) return null;
  const status = flags & 8 ? 'charging' : ac === 0 ? 'discharging'
    : ac === 1 ? (percent === 100 ? 'full' : 'notCharging') : null;
  return { percent, status };
}

export function windowsMetrics(row) {
  const net = new Map();
  for (const entry of Array.isArray(row.net) ? row.net : []) {
    if (!Array.isArray(entry)) continue;
    const [id, rx, tx] = entry;
    if (typeof id === 'string' && id && [rx, tx].every(n => Number.isSafeInteger(n) && n >= 0)) {
      net.set(id, { rx, tx });
    }
  }
  const gpu = Number.isInteger(row.gpu) && row.gpu >= 0 && row.gpu <= 100 ? row.gpu : null;
  return { gpu, battery: batteryInfo(row.battery), net: net.size ? net : null, netTime: row.time };
}

// One line per on-demand request. Allow a slow first PDH initialization without
// blocking the other metrics or starting another process on every poll.
export function createWindowsReader(launch = startHelper, now = () => performance.now()) {
  let worker, pending, idle, retryAt = 0, disposed = false;

  function stop(failed) {
    clearTimeout(idle);
    if (failed) retryAt = now() + 30000;
    const child = worker;
    worker = undefined;
    pending?.finish(null);
    if (child && child.exitCode == null && child.signalCode == null) {
      child.stdin.end();
      const kill = setTimeout(() => child.kill(), 750);
      kill.unref();
      child.once('close', () => clearTimeout(kill));
    }
  }

  function open() {
    const child = worker = launch();
    const failed = () => { if (child === worker) stop(true); };
    child.on('error', failed);
    child.once('close', failed);
    child.stdin.on('error', failed);
    child.stdout.on('error', failed);
    let buffer = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', chunk => {
      if (child !== worker) return;
      buffer += chunk;
      if (buffer.length > 65536 || !pending) return failed();
      if (!buffer.endsWith('\n')) return;
      try {
        const row = JSON.parse(buffer);
        buffer = '';
        if (!Number.isSafeInteger(row.time) || row.time < 0) return failed();
        pending.finish(windowsMetrics(row));
      } catch { failed(); }
    });
  }

  async function read() {
    if (disposed || now() < retryAt) return null;
    if (!pending) {
      try {
        if (!worker) open();
        clearTimeout(idle);
        // Also bound a stuck helper, even if many clients are waiting on it.
        idle = setTimeout(() => stop(Boolean(pending)), 15000);
        idle.unref();
        const { promise, resolve } = Promise.withResolvers();
        pending = { promise, finish(value) { pending = undefined; resolve(value); } };
        worker.stdin.write('sample\n');
      } catch { stop(true); return null; }
    }
    if (!pending) return null;
    let timer;
    try {
      return await Promise.race([pending.promise, new Promise(resolve => {
        timer = setTimeout(() => resolve(null), 1200);
      })]);
    } finally { clearTimeout(timer); }
  }

  return { read, dispose() { disposed = true; stop(false); } };
}
