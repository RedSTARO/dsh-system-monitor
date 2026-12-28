// Shared by the host and the generated client. Only these four fields may be
// stored. Width-dependent folding and measurements never enter this record.
export const intervals = [1, 2, 3, 5];
export const levels = ['compact', 'standard', 'detailed'];
export const metrics = ['cpu', 'memory', 'gpu', 'disk', 'network', 'battery'];
export const thresholds = { early: [70, 90], normal: [80, 95], late: [90, 98], off: null };
export const defaults = { seconds: 2, level: 'standard', visible: metrics, colors: 'normal' };

const fields = {
  seconds: n => intervals.includes(n),
  level: value => levels.includes(value),
  visible: keys => Array.isArray(keys) && keys.length > 0 && keys.length <= metrics.length &&
    keys.every(key => metrics.includes(key)) && new Set(keys).size === keys.length,
  colors: value => typeof value === 'string' && Object.hasOwn(thresholds, value),
};

export function validDisplay(value, partial = false) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const keys = Object.keys(value);
  return (partial ? keys.length > 0 : keys.length === Object.keys(fields).length) &&
    keys.every(k => Object.hasOwn(fields, k) && fields[k](value[k]));
}

export function validSnapshot(value) {
  return value != null && Object.keys(value).length === 2 && Number.isSafeInteger(value.revision) &&
    value.revision >= 0 && validDisplay(value.prefs);
}

export function preferences(input) {
  const visible = metrics.filter(key => Array.isArray(input?.visible) && input.visible.includes(key));
  return {
    seconds: fields.seconds(input?.seconds) ? input.seconds : defaults.seconds,
    level: fields.level(input?.level) ? input.level : defaults.level,
    visible: visible.length ? visible : defaults.visible,
    colors: fields.colors(input?.colors) ? input.colors : defaults.colors,
  };
}
