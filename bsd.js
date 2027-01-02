import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execute = promisify(execFile);
const virtual = /^(?:lo\d*$|(?:utun|tun|tap|wg|ipsec|gif|stf|gre|awdl|llw|ap|anpi|p2p|bridge|vlan|vmenet|vmnet|vnic|epair|pflog|pfsync|enc|carp|vether|feth|pktap|bond|lagg|ppp)\d)/;

export function netstatCounters(raw, platform) {
  if (!raw) return null;
  const [header, ...lines] = raw.trim().split('\n');
  const columns = header.split(/\s+/);
  const input = columns.indexOf('Ibytes'), output = columns.indexOf('Obytes');
  if (columns.slice(0, 4).join(' ') !== 'Name Mtu Network Address' || input < 4 || output <= input) return null;
  const counters = new Map();
  for (const line of lines) {
    const fields = line.trim().split(/\s+/);
    const [name, , network] = fields;
    if (!name || name.endsWith('*') || virtual.test(name)) continue;
    // Use the link row, not one copy per IPv4/IPv6 address. NetBSD can omit
    // the link row and repeats the same interface totals on each address.
    if (platform !== 'netbsd' && !/^<Link(?:#\d+)?>$/.test(network)) continue;
    const shift = columns.length - fields.length;
    if (shift !== 0 && !(shift === 1 && /^\d+$/.test(fields[3]))) continue; // no hardware address
    const rx = fields[input - shift], tx = fields[output - shift];
    if ([rx, tx].every(n => /^\d+$/.test(n) && Number.isSafeInteger(Number(n)))) {
      counters.set(name, { rx: Number(rx), tx: Number(tx) });
    }
  }
  return counters.size ? counters : null;
}

const states = new Map([
  ['charged', 'full'], ['charging', 'charging'], ['finishing charge', 'charging'],
  ['discharging', 'discharging'], ['not charging', 'notCharging'],
]);

export function macBattery(raw) {
  if (!raw || raw.includes('Battery Polling is Stopped')) return null;
  for (const line of raw.split('\n')) {
    // pmset also lists UPS devices; only accept an internal system battery.
    const match = line.match(/^\s*-\s*InternalBattery(?:-\d+)?(?:\s+\(id=-?\d+\))?\s+(\d{1,3})%;\s*(.*)$/i);
    if (!match || Number(match[1]) > 100 || /present:\s*(?:false|0)\b/i.test(line)) continue;
    const state = match[2].match(/^(?:AC attached;\s*)?(not charging|charging|charged|discharging|finishing charge)\b/i);
    return { percent: Number(match[1]), status: states.get(state?.[1].toLowerCase()) ?? null };
  }
  return null;
}

export function macGpu(raw) {
  let peak = null;
  for (const line of raw?.split('\n') ?? []) {
    if (!line.includes('"PerformanceStatistics"')) continue;
    const value = Number(line.match(/"Device Utilization %"\s*=\s*(\d+(?:\.\d+)?)\s*[,}]/)?.[1]);
    if (value <= 100 && (peak === null || value > peak)) peak = Math.round(value);
  }
  return peak;
}

function freeBsdBattery(raw) {
  // ACPI bits: discharging, charging, critical. Both low bits set is invalid or absent.
  const match = raw.trim().match(/^(\d{1,3})\s+([012456])$/);
  if (!match || Number(match[1]) > 100) return null;
  const percent = Number(match[1]), flags = Number(match[2]);
  const status = flags & 2 ? 'charging' : flags & 1 ? 'discharging' : percent === 100 ? 'full' : 'notCharging';
  return { percent, status };
}

function openBsdBattery(raw) {
  // apm -bla prints state, percentage and AC status. Ignore absent and unknown batteries.
  const match = raw.trim().match(/^([0-3])\s+(\d{1,3})\s+(0|1|2|255)$/);
  if (!match || Number(match[2]) > 100) return null;
  const percent = Number(match[2]);
  const status = match[1] === '3' ? 'charging' : match[3] === '0' ? 'discharging'
    : match[3] === '1' ? (percent === 100 ? 'full' : 'notCharging') : null;
  return { percent, status };
}

export function createBsdReader(platform, run = execute, now = () => performance.now()) {
  if (!['darwin', 'freebsd', 'openbsd', 'netbsd'].includes(platform)) return null;
  const mac = platform === 'darwin';
  const controller = new AbortController();
  const retryAt = new Map();

  // No shell, inherited credentials, root-only probes or persistent workers.
  // A denied, missing or stuck utility must not disable the other readings.
  async function probe(path, args, parse) {
    if (now() < (retryAt.get(path) ?? 0)) return null;
    try {
      const { stdout } = await run(path, args, {
        signal: controller.signal, timeout: 1000, killSignal: 'SIGKILL', maxBuffer: 1024 * 1024,
        encoding: 'utf8', cwd: '/', env: { LC_ALL: 'C' }, shell: false,
      });
      const value = parse(stdout);
      if (value !== null) return value;
    } catch { /* Sensor unavailable. */ }
    retryAt.set(path, now() + 30000);
    return null;
  }

  function readBattery() {
    if (mac) return probe('/usr/bin/pmset', ['-g', 'batt'], macBattery);
    if (platform === 'freebsd') return probe('/sbin/sysctl', ['-n', 'hw.acpi.battery.life', 'hw.acpi.battery.state'], freeBsdBattery);
    if (platform === 'openbsd') return probe('/usr/sbin/apm', ['-bla'], openBsdBattery);
    return null;
  }

  async function read() {
    if (controller.signal.aborted) return null;
    const [network, battery, gpu] = await Promise.all([
      probe(mac ? '/usr/sbin/netstat' : '/usr/bin/netstat', [platform === 'netbsd' ? '-ibnv' : '-ibn'],
        raw => ({ net: netstatCounters(raw, platform), netTime: now() })),
      readBattery(),
      mac ? probe('/usr/sbin/ioreg', ['-r', '-c', 'IOAccelerator', '-d', '1', '-w', '0'], macGpu) : null,
    ]);
    return controller.signal.aborted ? null : { net: null, ...network, battery, gpu };
  }

  return { read, dispose() { controller.abort(); } };
}
