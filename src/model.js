import { defaults, intervals, levels, preferences, thresholds, validDisplay, validSnapshot } from './display.js';

// Display preferences are shared by all owner pages of this host profile. A
// pending edit previews immediately; only a host acknowledgement confirms it.
export function createPreferences(save, readLegacy = () => null) {
  const listeners = new Set();
  const lifetime = new AbortController();
  let state = { prefs: defaults, status: 'loadingPrefs', ready: false };
  let confirmed, queued, saving = false;
  function publish(prefs, status, ready = true) {
    state = { prefs, status, ready };
    for (const notify of listeners) notify();
  }
  async function flush() {
    saving = true;
    try {
      while (queued && !lifetime.signal.aborted) {
        const patch = queued;
        queued = undefined;
        const revision = confirmed.revision;
        const result = await save({ revision, patch }, lifetime.signal);
        if (lifetime.signal.aborted) return;
        if (!validSnapshot(result.display) || ![200, 409].includes(result.status) ||
            (result.status === 200 && result.display.revision !== revision + 1)) throw Error('Save failed');
        if (result.display.revision >= confirmed.revision) confirmed = result.display;
        if (result.status === 409 || confirmed.revision > result.display.revision) {
          queued = undefined;
          publish(confirmed.prefs, 'conflict');
          return;
        }
      }
      if (!lifetime.signal.aborted) publish(confirmed.prefs, 'saved');
    } catch {
      queued = undefined;
      if (!lifetime.signal.aborted) publish(confirmed.prefs, 'notSaved');
    } finally { saving = false; }
  }
  function update(patch) {
    if (!state.ready || lifetime.signal.aborted || !validDisplay(patch, true)) return;
    queued = { ...queued, ...patch };
    publish(preferences({ ...state.prefs, ...patch }), 'saving');
    if (!saving) return flush();
  }
  function receive(display) {
    if (lifetime.signal.aborted) return;
    if (!validSnapshot(display)) {
      if (!saving && state.ready) publish(state.prefs, 'prefsUnavailable', false);
      else if (!confirmed && state.status === 'loadingPrefs') publish(defaults, 'prefsUnavailable', false);
      return;
    }
    if (confirmed && (display.revision < confirmed.revision ||
        (display.revision === confirmed.revision && state.ready))) return;
    const first = !confirmed;
    confirmed = display;
    if (saving) return;
    publish(display.prefs, display.revision ? 'saved' : 'shared');
    if (first && display.revision === 0) {
      // v1.4 and earlier: read the one old key only on an uninitialized host.
      // Never persist new edits to the browser, even when the host is offline.
      let old;
      try { old = JSON.parse(readLegacy()); } catch { return; }
      if (validDisplay(old, true)) return update(preferences(old));
    }
  }
  return {
    snapshot: () => state,
    subscribe(notify) { listeners.add(notify); return () => listeners.delete(notify); },
    receive, update,
    dispose() { lifetime.abort(); listeners.clear(); queued = undefined; },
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

// One cancellable poll for readings and settings. Discard superseded reads
// before either the trend history or the shared preferences see their result.
export function createFeed(read, visibility, initialSeconds, receiveDisplay) {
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
      receiveDisplay?.(data.display);
      hasGpu ||= data.gpu != null;
      hasNetwork ||= data.hasNetwork;
      const updated = Date.now();
      const history = appendSample(state.history, data, updated);
      publish({ data, hasGpu, hasNetwork, recovered: state.failed, updated, history });
    } catch (error) {
      if (request !== controller) return;
      const denied = error?.status === 401 || error?.status === 403;
      receiveDisplay?.(null);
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
