// Lottie/TGS color helpers. Only Fill/Stroke and Gradient color properties are touched.
const HEX_RE = /^#[0-9a-f]{6}$/i;
export function normalizeHex(value) {
  const s = String(value || '').trim();
  return HEX_RE.test(s) ? s.toUpperCase() : '';
}
const tupleHex = (a) => {
  if (!Array.isArray(a) || a.length < 3 || a.length > 4) return '';
  const rgb = a.slice(0, 3).map(Number);
  if (!rgb.every((v) => Number.isFinite(v) && v >= 0 && v <= 1)) return '';
  return '#' + rgb.map((v) => Math.round(v * 255).toString(16).padStart(2, '0')).join('').toUpperCase();
};
const hexRgb = (hex) => {
  const s = normalizeHex(hex);
  return s ? [parseInt(s.slice(1, 3), 16), parseInt(s.slice(3, 5), 16), parseInt(s.slice(5, 7), 16)] : null;
};
const setTuple = (arr, mapping) => {
  const old = tupleHex(arr), next = old && mapping[old];
  const rgb = next && hexRgb(next);
  if (!rgb) return 0;
  arr[0] = rgb[0] / 255; arr[1] = rgb[1] / 255; arr[2] = rgb[2] / 255;
  return 1;
};
function walkSolid(value, visit) {
  if (Array.isArray(value)) {
    if (tupleHex(value)) { visit(value); return; }
    for (const child of value) walkSolid(child, visit);
  } else if (value && typeof value === 'object') {
    for (const child of Object.values(value)) walkSolid(child, visit);
  }
}
function walkGradient(value, stops, visit) {
  if (Array.isArray(value)) {
    if (value.length && value.every((v) => typeof v === 'number' && Number.isFinite(v))) {
      const n = Math.max(0, Math.min(64, Number(stops) || Math.floor(value.length / 4)));
      if (n && value.length >= n * 4) {
        for (let i = 0; i < n; i++) visit([value[i * 4 + 1], value[i * 4 + 2], value[i * 4 + 3], 1], (rgb) => {
          value[i * 4 + 1] = rgb[0] / 255;
          value[i * 4 + 2] = rgb[1] / 255;
          value[i * 4 + 3] = rgb[2] / 255;
        });
      }
      return;
    }
    for (const child of value) walkGradient(child, stops, visit);
  } else if (value && typeof value === 'object') {
    for (const child of Object.values(value)) walkGradient(child, stops, visit);
  }
}
function visitLottieColorProperties(root, visit, gradient = false) {
  const stack = [root], seen = new Set();
  while (stack.length) {
    const node = stack.pop();
    if (!node || typeof node !== 'object' || seen.has(node)) continue;
    seen.add(node);
    if (Array.isArray(node)) {
      for (const child of node) if (child && typeof child === 'object') stack.push(child);
      continue;
    }
    if (node.c && typeof node.c === 'object' && node.c.k !== undefined) {
      walkSolid(node.c.k, (tuple) => visit(tuple, null));
    }
    if ((node.ty === 'gf' || node.ty === 'gs') && node.g && node.g.k !== undefined) {
      walkGradient(node.g.k, node.g.p, visit);
    }
    for (const child of Object.values(node)) if (child && typeof child === 'object') stack.push(child);
  }
}
export function extractLottieColors(json) {
  const counts = new Map();
  visitLottieColorProperties(json, (tuple) => {
    const hex = tupleHex(tuple);
    if (hex) counts.set(hex, (counts.get(hex) || 0) + 1);
  });
  return [...counts.entries()].map(([hex, count]) => ({ hex, count })).sort((a, b) => b.count - a.count || a.hex.localeCompare(b.hex));
}
export function applyColorEditsToJson(json, edits) {
  const mapping = {};
  if (edits && typeof edits === 'object' && !Array.isArray(edits)) {
    for (const [oldValue, newValue] of Object.entries(edits)) {
      const oldHex = normalizeHex(oldValue), newHex = normalizeHex(newValue);
      if (oldHex && newHex && oldHex !== newHex) mapping[oldHex] = newHex;
    }
  }
  if (!Object.keys(mapping).length) return 0;
  let changed = 0;
  visitLottieColorProperties(json, (tuple, setGradient) => {
    if (setGradient) {
      const old = tupleHex(tuple), rgb = old && hexRgb(mapping[old] || '');
      if (rgb) { setGradient(rgb); changed++; }
    } else changed += setTuple(tuple, mapping);
  });
  return changed;
}
export function hasColorEdits(edits) {
  if (!edits || typeof edits !== 'object' || Array.isArray(edits)) return false;
  return Object.values(edits).some((m) => m && typeof m === 'object' && Object.entries(m).some(([a, b]) => {
    const x = normalizeHex(a), y = normalizeHex(b); return !!x && !!y && x !== y;
  }));
}
export function applyColorEditsToEntries(entries, allEdits) {
  let replaced = 0;
  for (const entry of entries || []) {
    const edits = allEdits && typeof allEdits === 'object' ? allEdits[entry.name] : null;
    if (!edits || !hasColorEdits({ one: edits })) continue;
    const count = applyColorEditsToJson(entry.json, edits);
    if (count) { entry.text = JSON.stringify(entry.json); replaced += count; }
  }
  return replaced;
}
export const COLOR_PRESETS = [
  { name: 'مشکی', hex: '#111111' }, { name: 'سفید', hex: '#FFFFFF' },
  { name: 'خاکستری', hex: '#808080' }, { name: 'قرمز', hex: '#EF4444' },
  { name: 'نارنجی', hex: '#F97316' }, { name: 'زرد', hex: '#FACC15' },
  { name: 'لیمویی', hex: '#84CC16' }, { name: 'سبز', hex: '#22C55E' },
  { name: 'فیروزه‌ای', hex: '#14B8A6' }, { name: 'آبی روشن', hex: '#06B6D4' },
  { name: 'آبی', hex: '#3B82F6' }, { name: 'سرمه‌ای', hex: '#1E3A8A' },
  { name: 'بنفش', hex: '#8B5CF6' }, { name: 'ارغوانی', hex: '#D946EF' },
  { name: 'صورتی', hex: '#EC4899' }, { name: 'قهوه‌ای', hex: '#92400E' },
];
