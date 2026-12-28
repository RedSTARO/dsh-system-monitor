// These are per-browser presentation choices, not Host configuration. A phone
// and a wide monitor looking at the same DSH instance can use different layouts.
export const storageKey = 'dsh.systemMonitor.display.v1';
export const intervals = [1, 2, 3, 5];
export const levels = ['compact', 'standard', 'detailed'];
export const metrics = ['cpu', 'memory', 'gpu', 'disk', 'network', 'battery'];
export const thresholds = { early: [70, 90], normal: [80, 95], late: [90, 98], off: null };
export const defaults = { seconds: 2, level: 'standard', visible: metrics, colors: 'normal' };

export function preferences(input) {
  const visible = metrics.filter(key => Array.isArray(input?.visible) && input.visible.includes(key));
  return {
    seconds: intervals.includes(input?.seconds) ? input.seconds : defaults.seconds,
    level: levels.includes(input?.level) ? input.level : defaults.level,
    visible: visible.length ? visible : defaults.visible,
    colors: typeof input?.colors === 'string' && Object.hasOwn(thresholds, input.colors) ? input.colors : defaults.colors,
  };
}

export function createPreferences(storage) {
  const listeners = new Set();
  function load() {
    try { return { prefs: preferences(JSON.parse(storage().getItem(storageKey))), writable: true }; }
    catch { return { prefs: defaults, writable: false }; }
  }
  let state = load();
  function publish(next) {
    state = next;
    for (const notify of listeners) notify();
  }
  return {
    snapshot: () => state,
    subscribe(notify) { listeners.add(notify); return () => listeners.delete(notify); },
    reload() { publish(load()); },
    update(patch) {
      const prefs = preferences({ ...state.prefs, ...patch });
      let writable = true;
      try { storage().setItem(storageKey, JSON.stringify(prefs)); }
      catch { writable = false; }
      publish({ prefs, writable });
    },
  };
}

export function tone(percent, colors) {
  const limits = thresholds[colors];
  if (!limits || percent == null) return 'neutral';
  return percent >= limits[1] ? 'critical' : percent >= limits[0] ? 'high' : 'normal';
}

function sizeNumber(bytes, power) {
  const n = bytes / 1024 ** power;
  return n.toFixed(power > 0 && n < 100 ? 1 : 0);
}

export function capacityText({ used, total }) {
  const power = total >= 1024 ** 4 ? 4 : total >= 1024 ** 3 ? 3 : 2;
  return `${sizeNumber(used, power)} / ${sizeNumber(total, power)} ${['MiB', 'GiB', 'TiB'][power - 2]}`;
}

export function remainingText({ used, total }) {
  const remaining = Math.max(0, total - used);
  const power = Math.min(4, Math.floor(Math.log2(Math.max(remaining, 1)) / 10));
  return `${sizeNumber(remaining, power)} ${['B', 'KiB', 'MiB', 'GiB', 'TiB'][power]}`;
}

export function speed(bytes) {
  const units = ['B/s', 'KB/s', 'MB/s', 'GB/s', 'TB/s'];
  let unit = 0;
  while (bytes >= 999.5 && unit < units.length - 1) { bytes /= 1000; unit++; }
  return `${bytes.toFixed(unit && bytes < 10 ? 1 : 0)} ${units[unit]}`;
}

export function networkRates(data) {
  return ['up', 'down'].map(direction => ({
    direction, text: data?.network ? speed(data.network[direction]) : data?.warming ? '…' : '—',
  }));
}

// A pre-1.4 host omits the field. Current hosts always send it, using null
// when the system battery cannot be read. A pending/failed request is neither.
export function batteryIssue(data) {
  if (!data) return null;
  if (!Object.hasOwn(data, 'battery')) return 'batteryReload';
  return data.battery == null ? 'batteryUnreadable' : null;
}

export function available(key, state) {
  if (key === 'gpu') return state.hasGpu !== false;
  if (key === 'network') return state.hasNetwork !== false;
  if (key === 'battery') return state.data?.battery != null;
  return true;
}

export function reading(key, data, colors) {
  const value = data?.[key];
  const capacity = key === 'memory' || key === 'disk';
  const battery = key === 'battery';
  const percent = capacity || battery ? value?.percent : key === 'network' ? null : value;
  const power = battery ? value?.status : null;
  // Battery reports charge remaining, not resource usage. A full battery is healthy.
  let load = percent;
  if (battery && percent != null) load = power === 'charging' || power === 'full' ? 0 : 100 - percent;
  const status = tone(load, colors);
  let warning = status === 'high' || status === 'critical' ? status : null;
  if (battery && warning) warning = status === 'high' ? 'lowBattery' : 'criticalBattery';
  return {
    percent, power, status, warning, amount: capacity && value ? capacityText(value) : null,
    text: percent == null ? (key === 'cpu' && data?.warming ? '…' : '—') : `${percent}%`,
  };
}

// Room is the plugin's own CSS-anchored box between the title controls and
// the conversation body. If the tabs disappear, stay in the utility slot.
const compactTitleWidth = 220;

export function placement({ width, height }, views, chinese) {
  const inset = width < 520 ? 8 : 14;
  // Only the two built-in tabs have known short labels. For other view
  // rosters use DSH's conservative 120px budget + More button and insets.
  const builtin = views.length === 2 && views.includes('chat') && views.includes('trajectory');
  const reserve = builtin ? (chinese ? 182 : 226) : 76 + 120 * views.length;
  const free = Math.floor(width) - reserve - inset;
  if (views.length >= 2 && height >= 38 && height < 80 && free >= 126) return { tabs: true, width: free, inset };
  return { tabs: false, width: width >= 1050 ? Math.min(900, width - 700) : width >= 440 ? compactTitleWidth : 128, inset: 0 };
}

// Budget the longest possible reading, never the current digits: a change
// from 9% to 100% must not move a control or make another metric disappear.
export function layout(width, requested, keys) {
  const items = [...keys];
  const candidates = levels.slice(0, levels.indexOf(requested) + 1).reverse();
  // Try tighter spacing before folding a metric. Rates share a single column.
  while (items.length) {
    for (const level of candidates) {
      const compact = level === 'compact';
      const budget = items.reduce((sum, key) => {
        if (key === 'network') return sum + (compact ? 92 : 100);
        if (key === 'battery') return sum + (compact ? 106 : 122);
        if (compact) return sum + (key === 'disk' ? 104 : 92);
        const detail = level === 'detailed' && (key === 'memory' || key === 'disk');
        return sum + (key === 'disk' ? 116 : 106) + (detail ? 116 : 0);
      }, compact ? 16 : 36);
      if (budget <= width) return { items, level };
    }
    // Keep the core pair in title-sized spaces. Else try stacking all
    // labels before folding anything, regardless of which metrics are on.
    if (items.length <= 2 || width > compactTitleWidth) {
      const stacked = items.reduce((sum, key) => sum + (key === 'network' ? 92 : 62), 0);
      if (stacked <= width || items.length === 1) return { items, level: 'mini' };
    }
    items.pop();
  }
  return { items, level: 'mini' };
}

// Only CPU/GPU percentages survive between samples, in the active feed's
// memory. Use receipt times rather than assuming a constant refresh rate.
export function appendSample(previous, data, now) {
  const recent = !data.warming && previous?.at(-1)?.time < now
    ? previous.filter(p => now - p.time <= 60000).slice(-60) : [];
  return [...recent, { time: now, cpu: data.cpu, gpu: data.gpu }];
}

export function usageTrend(history, key) {
  const end = history.at(-1)?.time;
  const values = [];
  let path = '', connected = false;
  for (const sample of history) {
    const value = sample[key];
    if (!Number.isFinite(value)) { connected = false; continue; }
    values.push(value);
    const x = 148 - (end - sample.time) * 146 / 60000;
    const y = 32 - value * 0.30;
    path += `${connected ? 'L' : 'M'}${x.toFixed(2)} ${y.toFixed(2)}`;
    connected = true;
  }
  return { peak: values.length ? Math.max(...values) : null, path: values.length >= 4 ? path : '' };
}

// Treat the trigger and portaled surface as one hover target. Click/tap
// always pins a preview; it never depends on the ordering of focus and click.
export function createDisclosure(publish) {
  let mode = 'closed', timer, keyboard = false;
  function change(next) {
    clearTimeout(timer);
    if (mode === next) return;
    mode = next;
    publish(mode);
  }
  function dismiss() {
    keyboard = false;
    change('closed');
  }
  return {
    enter() {
      clearTimeout(timer);
      if (mode === 'closed') timer = setTimeout(() => change('preview'), 220);
    },
    leave() {
      clearTimeout(timer);
      if (mode === 'preview' && !keyboard) timer = setTimeout(dismiss, 180);
    },
    focus() {
      clearTimeout(timer);
      keyboard = true;
      if (mode === 'closed') change('preview');
    },
    toggle() { if (mode === 'pinned') dismiss(); else change('pinned'); },
    dismiss,
    cancel() { clearTimeout(timer); },
  };
}

export function detailPosition(rect, viewport, pointerX) {
  const margin = 10, gap = 6;
  const width = Math.min(352, Math.max(0, viewport.width - margin * 2));
  // Keep a route into the card even from the left end of a long readings row.
  const x = pointerX == null ? rect.right : Math.max(rect.left, Math.min(pointerX, rect.right));
  const left = Math.max(margin, Math.min(rect.right - width, x - 24, viewport.width - width - margin));
  const above = rect.top - margin - gap;
  const below = viewport.height - rect.bottom - margin - gap;
  const flip = below < 360 && above > below;
  // Bridge only the horizontal intersection, never the neighboring controls.
  const bridgeLeft = Math.max(0, rect.left - left);
  const bridgeRight = Math.max(0, left + width - rect.right);
  return { left, width, gap, bridgeLeft, bridgeRight, maxHeight: Math.max(0, flip ? above : below),
    ...(flip ? { bottom: viewport.height - rect.top + gap } : { top: rect.bottom + gap }) };
}

// A single cancellable loop serves all readers. A refreshed interval replaces
// the pending wait, whereas changing a display option does not touch the wire.
export function createFeed(read, visibility, initialSeconds) {
  const listeners = new Set();
  let state = { message: 'loading' };
  let seconds = initialSeconds;
  let request, timer, timeout;
  let hasGpu, hasNetwork;
  function publish(value) {
    state = value;
    for (const notify of listeners) notify();
  }
  function schedule() {
    clearTimeout(timer);
    if (request || !listeners.size || visibility.hidden) return;
    const wait = state.message === 'denied' ? 30000 : state.failed ? 5000 : state.data?.warming ? 450 : seconds * 1000;
    timer = setTimeout(poll, wait);
  }
  async function poll() {
    const controller = new AbortController();
    request = controller;
    timeout = setTimeout(() => controller.abort(), 5500);
    try {
      const data = await read(controller.signal);
      if (request !== controller) return;
      if (typeof data?.warming !== 'boolean') throw new Error('Invalid sample');
      hasGpu ||= data.gpu != null;
      hasNetwork ||= data.hasNetwork;
      const updated = Date.now();
      const history = appendSample(state.history, data, updated);
      publish({ data, hasGpu, hasNetwork, recovered: state.failed, updated, history });
    } catch (error) {
      if (request !== controller) return;
      const denied = error?.status === 401 || error?.status === 403;
      publish({ message: denied ? 'denied' : 'retry', failed: true, hasGpu, hasNetwork });
    } finally {
      if (request === controller) {
        clearTimeout(timeout);
        request = undefined;
        schedule();
      }
    }
  }
  function stop() {
    clearTimeout(timer);
    clearTimeout(timeout);
    request?.abort();
    request = undefined;
  }
  function refresh() {
    stop();
    if (!visibility.hidden) poll();
    else publish({ message: 'loading', hasGpu, hasNetwork });
  }
  return {
    snapshot: () => state,
    setSeconds(value) {
      if (seconds === value || !intervals.includes(value)) return;
      seconds = value;
      schedule();
    },
    subscribe(notify) {
      listeners.add(notify);
      if (listeners.size === 1) {
        visibility.addEventListener('visibilitychange', refresh);
        refresh();
      }
      return () => {
        listeners.delete(notify);
        if (!listeners.size) {
          visibility.removeEventListener('visibilitychange', refresh);
          stop();
          state = { message: 'loading', hasGpu, hasNetwork };
        }
      };
    },
  };
}
