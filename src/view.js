import { intervals, levels, metrics, thresholds, defaults } from './display.js';
import { createPreferences, createFeed,
  available, batteryIssue, reading, remainingText, networkRates, placement, layout, createDisclosure, detailPosition, usageTrend } from './model.js';

const ns = 'local-system-monitor';
const header = 'conversation.session.header.utilities';

async function readSample(signal) {
  const response = await fetch('/api/local-system-monitor', {
    signal, mode: 'same-origin', credentials: 'same-origin', cache: 'no-store', redirect: 'error',
  });
  if (!response.ok) throw Object.assign(new Error('Sample unavailable'), { status: response.status });
  return response.json();
}

async function saveDisplay(change, signal) {
  const response = await fetch('/api/local-system-monitor/preferences', {
    method: 'POST', mode: 'same-origin', credentials: 'same-origin', cache: 'no-store', redirect: 'error',
    signal: AbortSignal.any([signal, AbortSignal.timeout(6000)]),
    headers: { 'Content-Type': 'application/json', 'X-DSH-Monitor': '1' }, body: JSON.stringify(change),
  });
  if (!response.ok && response.status !== 409) throw Error('Save failed');
  return { status: response.status, display: await response.json() };
}

export function monitorPlugin(React, dictionaries, css) {
  const { createElement: h, useState, useRef, useLayoutEffect, useSyncExternalStore } = React;
  function icon(name, size = 15) {
    const paths = {
      monitor: 'M3.5 15.5a8 8 0 1 1 13 0zM10 11.5l4-4',
      close: 'M5 5l10 10M15 5 5 15',
      chevron: 'M5 8l5 5 5-5',
      pulse: 'M1 10h4l3-7 4 14 3-7h4',
      down: 'M10 3v14m-6-6 6 6 6-6', up: 'M10 17V3M4 9l6-6 6 6',
    };
    return h('svg', { 'aria-hidden': true, width: size, height: size, viewBox: '0 0 20 20', fill: 'none',
      stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round' }, h('path', { d: paths[name] }));
  }

  function ring(percent, charging) {
    return h('svg', { 'aria-hidden': true, width: 15, height: 15, viewBox: '0 0 16 16', fill: 'none', strokeWidth: 2.4 },
      h('circle', { cx: 8, cy: 8, r: 6, className: 'dsm-track' }),
      percent > 0 && h('circle', { cx: 8, cy: 8, r: 6, pathLength: 100, stroke: 'currentColor',
        strokeDasharray: `${percent} 100`, transform: 'rotate(-90 8 8)' }),
      charging && h('path', { d: 'M9 3.8 5.1 8.7h2.4L7 12.2l3.9-4.9H8.5Z', fill: 'currentColor' }));
  }

  function traffic(rates, t, showLabels = false) {
    return h('span', { key: 'network', className: 'dsm-net' }, rates.map(({ direction, text }) =>
      h('span', { key: direction, className: 'dsm-rate' }, icon(direction, 14),
        h('span', { className: showLabels ? 'dsm-caption' : 'dsm-sr' }, `${t(direction)} `),
        h('span', { className: 'dsm-rate-value' }, text))));
  }

  function Readings({ t, state, prefs, room, trigger, mode, id, hover, disclosure, toggle }) {
    const { data, message } = state;
    const keys = prefs.visible.filter(key => available(key, state));
    const { items, level } = layout(room.width, prefs.level, keys);
    const summary = [];
    const parts = items.map(key => {
      if (key === 'network') {
        const rates = networkRates(data);
        summary.push(...rates.map(({ direction, text }) => `${t(direction)} ${text}`));
        return traffic(rates, t);
      }
      const { percent, text, amount, power, status, warning } = reading(key, data, prefs.colors);
      const title = [t(key), text, amount, power && t(power), warning && t(warning)].filter(Boolean).join(' ');
      summary.push(title);
      return h('span', { className: 'dsm-item', key, 'data-tone': status },
        ring(percent, power === 'charging'),
        h('span', { className: 'dsm-label' }, t(key)), h('span', { className: 'dsm-number' }, text),
        level === 'detailed' && amount && h('span', { className: 'dsm-amount' }, amount));
    });
    const problem = message || (!keys.length ? 'missing' : '');
    const hint = [t('title'), ...(problem ? [t(problem)] : summary)].join(' · ');
    return h('button', {
      ref: trigger, type: 'button', className: 'dsm-readings', 'data-level': level,
      'aria-label': hint, 'aria-description': t(mode === 'pinned' ? 'closeDetails' : 'pinDetails'),
      'aria-expanded': mode !== 'closed', 'aria-controls': mode === 'closed' ? undefined : id,
      'aria-describedby': mode === 'preview' ? id : undefined,
      ...hover,
      onFocus: event => { if (event.currentTarget.matches(':focus-visible')) disclosure.focus(); },
      onClick: toggle,
      style: { maxWidth: room.width, right: room.tabs ? room.inset : undefined },
    }, problem ? h('span', { className: 'dsm-notice' }, t(`${problem}Short`)) : parts);
  }

  function UsageRow({ t, state, prefs, metric }) {
    const { data, history } = state;
    const { percent, text, amount, power, status, warning } = reading(metric, data, prefs.colors);
    const trend = (metric === 'cpu' || metric === 'gpu') && usageTrend(history, metric);
    let note = power && t(power);
    if (amount) note = t(metric === 'memory' ? 'available' : 'free', { amount: remainingText(data[metric]) });
    if (percent != null && trend && trend.peak != null) note = t('peak', { n: trend.peak });
    return h('div', { className: 'dsm-usage', 'data-tone': status },
      h('div', { className: 'dsm-usage-line' },
        h('span', { className: 'dsm-caption' }, t(metric)),
        h('span', { className: 'dsm-number' }, text),
        warning && h('span', { className: 'dsm-alert' }, t(warning)),
        note && h('span', { className: 'dsm-note' }, note)),
      percent == null ? h('span', { className: 'dsm-note' }, t(data.warming && metric === 'cpu' ? 'loadingShort' : 'missing')) :
        !trend ? h(React.Fragment, null,
          h('div', { className: 'dsm-meter', 'aria-hidden': true }, h('span', { style: { width: `${percent}%` } })),
          amount && h('span', { className: 'dsm-note' }, t('usedTotal', { amount }))) :
        h('div', { className: 'dsm-plot' }, trend.path
          ? h('svg', { viewBox: '0 0 150 34', preserveAspectRatio: 'none', 'aria-hidden': true },
            h('path', { d: trend.path, fill: 'none', stroke: 'currentColor', strokeWidth: 1.7,
              strokeLinejoin: 'round', strokeLinecap: 'round', vectorEffect: 'non-scaling-stroke' }))
          : h('span', { className: 'dsm-note' }, t('collecting'))));
  }

  function Details({ t, state, prefs, mode, id, surface, close }) {
    const pinned = mode === 'pinned';
    const { data, updated, message } = state;
    return h('section', { ref: surface, className: 'dsm-popover', id, role: pinned ? 'region' : 'tooltip',
      tabIndex: pinned ? 0 : undefined, 'aria-label': pinned ? t('details') : undefined },
      h('div', { className: 'dsm-popover-head' }, icon('pulse', 18), h('strong', null, t('details')),
        updated && h('span', { className: 'dsm-note' }, t('updated', { time: new Date(updated).toTimeString().slice(0, 8) })),
        pinned && h('button', { type: 'button', className: 'dsm-close', 'aria-label': t('closeDetails'), onClick: close }, icon('close', 16))),
      message ? h('div', { className: 'dsm-message' }, t(message)) : h(React.Fragment, null,
        h('div', { className: 'dsm-charts' }, ['cpu', 'gpu'].filter(key => available(key, state)).map(metric =>
          h(UsageRow, { key: metric, metric, t, state, prefs }))),
        ...['memory', 'disk', 'battery'].filter(key => available(key, state)).map(metric =>
          h(UsageRow, { key: metric, metric, t, state, prefs })),
        state.hasNetwork && traffic(networkRates(data), t, true)),
      h('div', { className: 'dsm-popover-footer' }, h('span', null, t('cadence', { n: prefs.seconds })),
        h('span', null, t(pinned ? 'pinned' : 'pinHint'))));
  }

  function useDetails(room, viewport, sessionId) {
    const trigger = useRef(null), card = useRef(null), pointer = useRef(null);
    const surface = useRef(null), focusOnPin = useRef(false);
    const id = React.useId();
    const [mode, setMode] = useState('closed');
    const [disclosure] = useState(() => createDisclosure(setMode));
    const open = mode !== 'closed';
    function toggle(event) {
      focusOnPin.current = event.detail === 0 && mode !== 'pinned';
      disclosure.toggle();
    }
    const hover = {
      onPointerEnter(event) {
        if (event.pointerType === 'touch' || !window.matchMedia('(any-hover: hover)').matches) return;
        if (event.currentTarget === trigger.current && !open) pointer.current = event.clientX;
        disclosure.enter();
      },
      onPointerMove(event) { if (!open && event.pointerType !== 'touch') pointer.current = event.clientX; },
      onPointerLeave: disclosure.leave,
      onPointerDown(event) {
        if (event.currentTarget === trigger.current && !open) pointer.current = event.clientX;
      },
    };
    const close = () => {
      // Escape during a pointer preview must not steal focus from the editor.
      const node = card.current;
      if (node?.contains(node.ownerDocument.activeElement)) trigger.current?.focus({ preventScroll: true });
      disclosure.dismiss();
    };
    useLayoutEffect(() => {
      disclosure.dismiss();
      return disclosure.cancel;
    }, [disclosure, sessionId]);
    useLayoutEffect(() => {
      if (!open) { pointer.current = null; return; }
      const node = card.current;
      const button = trigger.current;
      if (!node || !button) return;
      const doc = node.ownerDocument;
      const position = () => {
        const rect = button.getBoundingClientRect();
        const fit = detailPosition(rect, viewport, pointer.current);
        node.style.top = fit.top == null ? 'auto' : `${fit.top}px`;
        node.style.bottom = fit.bottom == null ? 'auto' : `${fit.bottom}px`;
        node.style.left = `${fit.left}px`;
        node.style.width = `${fit.width}px`;
        node.style.setProperty('--dsm-height', `${fit.maxHeight}px`);
        node.style.setProperty('--dsm-gap', `${fit.gap}px`);
        node.style.setProperty('--dsm-bridge-left', `${fit.bridgeLeft}px`);
        node.style.setProperty('--dsm-bridge-right', `${fit.bridgeRight}px`);
        node.dataset.side = fit.top == null ? 'above' : 'below';
      };
      const outside = event => {
        if (!node.contains(event.target) && !button.contains(event.target)) disclosure.dismiss();
      };
      position();
      const observer = new ResizeObserver(position);
      observer.observe(button);
      doc.addEventListener('pointerdown', outside, true);
      doc.addEventListener('focusin', outside, true);
      doc.addEventListener('visibilitychange', disclosure.dismiss);
      doc.defaultView?.addEventListener('blur', disclosure.dismiss);
      return () => {
        observer.disconnect();
        doc.removeEventListener('pointerdown', outside, true);
        doc.removeEventListener('focusin', outside, true);
        doc.removeEventListener('visibilitychange', disclosure.dismiss);
        doc.defaultView?.removeEventListener('blur', disclosure.dismiss);
      };
    }, [open, disclosure, room, viewport.width, viewport.height]);
    useLayoutEffect(() => {
      if (mode === 'pinned' && focusOnPin.current) surface.current?.focus({ preventScroll: true });
      focusOnPin.current = false;
    }, [mode]);
    function keyDown(event) {
      if (event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
      if (event.key === 'Tab' && mode === 'preview') { close(); return; }
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      close();
    }
    return { open, keyDown, buttonProps: { trigger, hover, disclosure, mode, id, toggle },
      wrapperProps: { ref: card, className: 'dsm-float', 'data-mode': mode, ...hover },
      cardProps: { surface, mode, id, close } };
  }

  function choices(t, ids, label, values, current, choose, hint) {
    return h('div', { className: 'dsm-pref', role: 'radiogroup', 'aria-labelledby': `${ids}-${label}`,
      'aria-describedby': `${ids}-${label}-help` },
      h('div', null, h('span', { id: `${ids}-${label}` }, t(label)),
        h('p', { id: `${ids}-${label}-help`, className: 'dsm-help' }, t(hint))),
      h('div', { className: 'dsm-choices', style: { '--dsm-count': values.length, '--dsm-index': values.indexOf(current) } }, values.map(value =>
        h('label', { key: value },
          h('input', { type: 'radio', name: `${ids}-${label}`, value, checked: value === current, onChange: () => choose(value) }),
          h('span', null, typeof value === 'number' ? t('seconds', { n: value }) : t(value))))));
  }

  function MetricOption({ t, ids, metric, state, prefs, update, issue }) {
    const { visible, colors } = prefs;
    const checked = visible.includes(metric);
    const locked = checked && visible.length === 1;
    const { text, amount, power, status, warning } = reading(metric, state.data, colors);
    const id = `${ids}-${metric}`;
    const descriptions = [id];
    if (issue === 'batteryReload' && checked) descriptions.push(`${ids}-reload`);
    if (locked) descriptions.push(`${ids}-help`);
    // The entire label is a hit target, while the switch keeps its 36×20 track.
    return h('label', { className: 'dsm-option', title: locked ? t('keepMetric') : undefined },
      h('span', null, t(metric)),
      h('span', { className: 'dsm-detail', id, 'data-tone': status },
        !state.data ? '—' : issue ? t(issue) : !available(metric, state) ? t('missing') :
          metric === 'network' ? traffic(networkRates(state.data), t) :
            h(React.Fragment, null, (amount || power) && h('span', { className: 'dsm-amount' }, amount || t(power)),
              h('span', { className: 'dsm-number' }, text),
              warning && h('span', { className: 'dsm-sr' }, t(warning)))),
      h('button', { type: 'button', className: 'dsm-switch', role: 'switch', 'aria-checked': checked,
        'aria-label': t(metric), 'aria-describedby': descriptions.join(' '),
        disabled: locked,
        onClick: () => update({ visible: checked ? visible.filter(key => key !== metric) : [...visible, metric] }),
      }, h('span', { 'aria-hidden': true })));
  }

  function Controls({ t, state, settings, update }) {
    const { prefs, status, ready } = settings;
    const { level, seconds, visible, colors } = prefs;
    const issue = batteryIssue(state.data);
    const showReloadHint = issue === 'batteryReload' && visible.includes('battery');
    const notice = state.message || (!ready && status);
    const ids = React.useId();
    return h('fieldset', { className: 'dsm-controls', disabled: !ready, 'aria-labelledby': `${ids}-title` },
      h('header', { className: 'dsm-heading' },
        h('h2', { id: `${ids}-title` }, t('title')),
        notice && h('p', { className: 'dsm-help', role: 'status', 'data-status': notice }, t(notice))),
      h('section', { className: 'dsm-group', 'aria-labelledby': `${ids}-appearance` },
        h('h3', { id: `${ids}-appearance` }, t('appearance')),
        h('div', { className: 'dsm-card' },
          choices(t, ids, 'frequency', intervals, seconds, seconds => update({ seconds }), 'frequencyHint'),
          choices(t, ids, 'detail', levels, level, level => update({ level }), `${level}Hint`),
          h('div', { className: 'dsm-pref' },
            h('div', null, h('label', { htmlFor: `${ids}-thresholds` }, t('thresholds')),
              h('p', { id: `${ids}-thresholds-help`, className: 'dsm-help' }, t('thresholdsHint'))),
            h('div', { className: 'dsm-selector' },
              h('select', { id: `${ids}-thresholds`, value: colors, 'aria-describedby': `${ids}-thresholds-help`,
                onChange: event => update({ colors: event.target.value }) },
                Object.entries(thresholds).map(([value, limits]) => h('option', { key: value, value },
                  limits ? `${t(value)} · ${limits[0]}% / ${limits[1]}%` : t(value)))),
              icon('chevron', 16)))),
        h('p', { className: 'dsm-help' }, t('hostScope'))),
      h('section', { className: 'dsm-group', 'aria-labelledby': `${ids}-items`, 'aria-describedby': `${ids}-help` },
        h('h3', { id: `${ids}-items` }, t('items')),
        h('div', { className: 'dsm-card' }, metrics.map(metric => h(MetricOption, {
          key: metric, t, ids, metric, state, prefs, update, issue: metric === 'battery' ? issue : null,
        }))),
        showReloadHint && h('p', { id: `${ids}-reload`, className: 'dsm-help', role: 'status' }, t('batteryReloadHint')),
        h('p', { className: 'dsm-help', id: `${ids}-help` }, t('narrow'))),
      h('div', { className: 'dsm-footer' },
        h('span', { role: 'status', 'data-status': status }, ready && t(status)),
        h('button', { type: 'button', disabled: status === 'saving', onClick: () => update(defaults) }, t('reset'))));
  }

  return {
    inject: ['slots', 'locale'],
    apply(ctx) {
      ctx.effect(() => ctx.locale.register(ns, dictionaries));
      const prefs = createPreferences(saveDisplay, () => window.localStorage.getItem('dsh.systemMonitor.display.v1'));
      ctx.effect(() => prefs.dispose);
      const feed = createFeed(readSample, document, defaults.seconds, prefs.receive);
      ctx.effect(() => prefs.subscribe(() => feed.setSeconds(prefs.snapshot().prefs.seconds)));

      const views = {
        subscribe: notify => ctx.slots.subscribe('conversation.view', notify),
        snapshot: () => ctx.slots.entries('conversation.view'),
      };
      function HeaderMonitor({ t, useDocumentPortal, useDocumentViewport, sessionId }) {
        const Portal = useDocumentPortal();
        const probe = useRef(null);
        const [box, setBox] = useState({ width: 0, height: 0 });
        const state = useSyncExternalStore(feed.subscribe, feed.snapshot);
        const settings = useSyncExternalStore(prefs.subscribe, prefs.snapshot);
        const roster = useSyncExternalStore(views.subscribe, views.snapshot);
        useLayoutEffect(() => {
          const measure = rect => setBox(old => old.width === rect.width && old.height === rect.height
            ? old : { width: rect.width, height: rect.height });
          const node = probe.current;
          measure(node.getBoundingClientRect());
          const observer = new ResizeObserver(([entry]) => measure(entry.contentRect));
          observer.observe(node);
          return () => observer.disconnect();
        }, []);
        const room = React.useMemo(() => placement(box, roster.map(entry => entry.options.id), t('memory') === '内存'),
          [box, roster, t]);
        const details = useDetails(room, useDocumentViewport(), sessionId);
        const readings = h(Readings, { t, room, prefs: settings.prefs, state, ...details.buttonProps });
        return h(React.Fragment, null,
          h('style', null, css),
          h('span', { className: 'dsm-head' }, !room.tabs && readings),
          h(Portal, { onKeyDownCapture: details.open ? details.keyDown : undefined },
            h('div', { className: 'dsm-space', ref: probe }, room.tabs && readings),
            details.open && h('div', details.wrapperProps,
              h(Details, { t, state, prefs: settings.prefs, ...details.cardProps })),
            h('span', { className: 'dsm-sr', role: 'status' }, state.failed ? t(state.message) : state.recovered ? t('recovered') : '')));
      }

      function MonitorSettings({ t }) {
        const settings = useSyncExternalStore(prefs.subscribe, prefs.snapshot);
        const state = useSyncExternalStore(feed.subscribe, feed.snapshot);
        return h('div', { className: 'dsm-page' }, h('style', null, css), h(Controls, { t, state, settings, update: prefs.update }));
      }
      ctx.slots.inject(header, () => ctx.slots.register({ name: header, id: ns, order: 100, locale: ns,
        registrant: 'system-monitor:readings' }, HeaderMonitor));
      const t = ctx.locale.bind(ns);
      ctx.slots.inject('settings.section', () => ctx.slots.register({
        name: 'settings.section', id: ns, order: 55, locale: ns, label: () => t('title'),
        registrant: 'system-monitor:settings',
      }, MonitorSettings));
      ctx.slots.inject('settings.section.icon', () => ctx.slots.register({
        name: 'settings.section.icon', id: ns, registrant: 'system-monitor:icon',
      }, ({ size }) => icon('monitor', size)));
    },
  };
}
