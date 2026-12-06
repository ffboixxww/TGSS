// text / logo image -> traced bezier paths (browser: native canvas text shaping + potrace wasm)
import { potrace, init } from '../vendor/potrace.js';
import { svgPathToCurves } from './lottie-tools.js';

let ready = null;
export const initTrace = () => (ready ||= init());

const FONTS = {
  russo: { family: 'RussoOne', url: 'fonts/RussoOne-Latin.woff2', weight: '400' },
  vazir_black: { family: 'VazirBlack', url: 'fonts/Vazirmatn-Black.woff2', weight: '900' },
  vazir_bold: { family: 'VazirBold', url: 'fonts/Vazirmatn-Bold.woff2', weight: '700' },
};
const loaded = new Set();
const customFamilies = new WeakMap();
let customFontSeq = 0;
export async function loadFont(key, customFile) {
  if (key === 'custom') {
    if (!customFile) throw new Error('برای استفاده از فونت دلخواه، ابتدا فایل فونت را انتخاب کن');
    let fam = customFamilies.get(customFile);
    if (!fam) { fam = 'CustomFont' + (++customFontSeq); customFamilies.set(customFile, fam); }
    if (!loaded.has(fam)) { const f = new FontFace(fam, await customFile.arrayBuffer()); await f.load(); document.fonts.add(f); loaded.add(fam); }
    return fam;
  }
  const f = FONTS[key] || FONTS.russo;
  if (!loaded.has(f.family)) { const ff = new FontFace(f.family, `url(${f.url})`, { weight: f.weight }); await ff.load(); document.fonts.add(ff); loaded.add(f.family); }
  return f.family;
}
export const hasArabic = (s) => /[؀-ۿݐ-ݿﭐ-﷿ﹰ-﻿]/.test(s);
export function pickFont(text, wanted) { if (wanted && wanted !== 'auto') return wanted; return hasArabic(text) ? 'vazir_black' : 'russo'; }

async function trace(canvas, tol) {
  await initTrace();
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  const img = ctx.getImageData(0, 0, canvas.width, canvas.height);
  const svg = await potrace(img, { turdsize: 5, turnpolicy: 4, alphamax: 1, opticurve: 1, opttolerance: tol, pathonly: false, extractcolors: false, posterizelevel: 2, posterizationalgorithm: 0 });
  const text = String(svg);
  if (text.length > 2_000_000) throw new Error('تعداد جزئیات لوگو بیش از حد زیاد است؛ تصویر ساده‌تری انتخاب کن');
  const ds = [...text.matchAll(/\sd="([^"]+)"/g)].map((m) => m[1]);
  if (!ds.length) throw new Error('potrace returned no path');
  if (ds.length > 2000) throw new Error('تعداد مسیرهای لوگو بیش از حد زیاد است؛ تصویر ساده‌تری انتخاب کن');
  // potrace emits decipoints with a flipped y axis: translate(tx,ty) scale(sx,sy)
  const tm = /translate\(([-\d.]+)[ ,]+([-\d.]+)\)\s*scale\(([-\d.]+)[ ,]+([-\d.]+)\)/.exec(text);
  const [tx, ty, sx, sy] = tm ? tm.slice(1, 5).map(Number) : [0, 0, 1, 1];
  const paths = ds.flatMap((d) => svgPathToCurves(d));
  const pointCount = paths.reduce((n, p) => n + p.v.length, 0);
  if (!paths.length || pointCount > 30000) throw new Error('تعداد نقاط لوگو بیش از حد زیاد است؛ تصویر ساده‌تری انتخاب کن');
  for (const p of paths) {
    p.v = p.v.map(([x, y]) => [tx + sx * x, ty + sy * y]);
    p.i = p.i.map(([x, y]) => [sx * x, sy * y]);
    p.o = p.o.map(([x, y]) => [sx * x, sy * y]);
  }
  return paths;
}
function cropBounds(canvas) {
  const { width: W, height: H } = canvas;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) throw new Error('مرورگر امکان خواندن تصویر را ندارد');
  const d = ctx.getImageData(0, 0, W, H).data;
  let x0 = W, y0 = H, x1 = 0, y1 = 0;
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) if (d[(y * W + x) * 4] < 128) { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
  return { x0, y0, x1: x1 + 1, y1: y1 + 1 };
}
// shift paths so box origin is (0,0)
function norm(paths, b) {
  for (const p of paths) p.v = p.v.map(([x, y]) => [x - b.x0, y - b.y0]);
  return { w: b.x1 - b.x0, h: b.y1 - b.y0, paths };
}

export async function traceText(text, { fontKey = 'auto', customFile = null, italic = 0.2, tol = 0.6 } = {}) {
  text = String(text ?? '').trim();
  if (!text) throw new Error('متن برای تبدیل به لوگو خالی است');
  const key = pickFont(text, fontKey);
  const family = await loadFont(key, customFile);
  let size = 280;
  const pad = 60;
  if (String(text).length > 80) throw new Error('متن بیش از ۸۰ نویسه است؛ کوتاه‌ترش کن');
  const probe = document.createElement('canvas').getContext('2d', { willReadFrequently: true });
  if (!probe) throw new Error('مرورگر امکان پردازش متن را ندارد');
  const arab = hasArabic(text);
  const fw = key === 'custom' ? '400' : (FONTS[key]?.weight || '400');
  probe.direction = arab ? 'rtl' : 'ltr';
  probe.font = `${fw} ${size}px "${family}"`;
  let w = Math.ceil(probe.measureText(text).width) + pad * 2 + Math.ceil(size * italic);
  if (w > 6000) {
    size = Math.max(100, Math.floor(size * 6000 / w));
    probe.font = `${fw} ${size}px "${family}"`;
    w = Math.ceil(probe.measureText(text).width) + pad * 2 + Math.ceil(size * italic);
  }
  if (!Number.isFinite(w) || w < 1 || w > 6000 || w * (size * 2 + pad) > 4_000_000) throw new Error('ابعاد متن برای پردازش بیش از حد بزرگ است');
  const c = document.createElement('canvas'); c.width = w; c.height = size * 2 + pad;
  const ctx = c.getContext('2d', { willReadFrequently: true });
  ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, c.width, c.height);
  ctx.fillStyle = '#000'; ctx.font = `${fw} ${size}px "${family}"`; ctx.textBaseline = 'alphabetic';
  ctx.direction = arab ? 'rtl' : 'ltr'; ctx.textAlign = 'center'; ctx.lang = arab ? 'fa' : 'en';
  // italic shear around the baseline
  const k = arab ? 0 : italic;
  ctx.setTransform(1, 0, -k, 1, k * (size * 1.25), 0);
  ctx.fillText(text, c.width / 2, size * 1.25);
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  return finish(c, tol);
}
export async function traceImage(file, { tol = 0.6, invert = false, threshold = 140 } = {}) {
  const bmp = await createImageBitmap(file);
  try {
    if (!bmp.width || !bmp.height || bmp.width * bmp.height > 25_000_000) throw new Error('ابعاد تصویر لوگو بیش از حد بزرگ است');
    const max = 600, s = Math.min(1, max / Math.max(bmp.width, bmp.height));
    const pad = 40, w = Math.max(1, Math.round(bmp.width * s)), h = Math.max(1, Math.round(bmp.height * s));
    const c = document.createElement('canvas'); c.width = w + pad * 2; c.height = h + pad * 2;
    const ctx = c.getContext('2d', { willReadFrequently: true });
    if (!ctx) throw new Error('مرورگر امکان پردازش تصویر را ندارد');
    ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, c.width, c.height);
    ctx.drawImage(bmp, pad, pad, w, h);
    const im = ctx.getImageData(0, 0, c.width, c.height), d = im.data;
    // Composite on white (alpha handled), then threshold on luminance.
    for (let i = 0; i < d.length; i += 4) {
      const lum = 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
      const dark = invert ? lum >= threshold : lum < threshold;
      d[i] = d[i + 1] = d[i + 2] = dark ? 0 : 255; d[i + 3] = 255;
    }
    ctx.putImageData(im, 0, 0);
    return await finish(c, tol);
  } finally { bmp.close?.(); }
}
async function finish(canvas, tol) {
  const b = cropBounds(canvas);
  if (b.x1 <= b.x0) throw new Error('nothing drawn');
  const paths = await trace(canvas, tol);
  return norm(paths, b);
}
