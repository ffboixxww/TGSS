// Pack-level pipeline: read zip -> analyse (candidates + pictures) ; build zip from AI plan.
import { findBlocks, blockInfo, blockToLottie, replaceBlock, checkTgs } from './lottie-tools.js';
import { traceText, traceImage } from './trace.js';

const te = new TextEncoder();
export async function sha1hex(str) {
  const h = await crypto.subtle.digest('SHA-1', te.encode(str));
  return [...new Uint8Array(h)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

const MAX_PACK_BYTES = 50 * 1024 * 1024;
const MAX_TGS_FILES = 200;
const MAX_TGS_BYTES = 4_000_000;
const MAX_TOTAL_TGS_BYTES = 32_000_000;

function gunzipLimited(raw, name, maxBytes = MAX_TGS_BYTES) {
  if (!globalThis.pako?.Inflate) throw new Error('کتابخانه فشرده‌سازی در دسترس نیست؛ صفحه را تازه کن');
  const inflator = new pako.Inflate({ windowBits: 31, chunkSize: 64 * 1024 });
  const chunks = [];
  let total = 0;
  inflator.onData = (chunk) => {
    total += chunk.byteLength;
    if (total > maxBytes) throw new Error('فایل خیلی بزرگ است: ' + name);
    chunks.push(chunk);
  };
  try { inflator.push(raw, true); }
  catch (e) {
    if (String(e?.message || '').includes('خیلی بزرگ')) throw e;
    throw new Error('فایل gzip معتبر نیست: ' + name);
  }
  if (inflator.err) throw new Error('فایل gzip معتبر نیست: ' + name);
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
  catch { throw new Error('متن فایل TGS معتبر نیست: ' + name); }
}

function validateLottieJson(json, name) {
  if (!json || typeof json !== 'object' || Array.isArray(json) ||
      !Number.isFinite(Number(json.w)) || !Number.isFinite(Number(json.h)) ||
      Number(json.w) <= 0 || Number(json.h) <= 0 ||
      Number(json.w) > 4096 || Number(json.h) > 4096 ||
      !Number.isFinite(Number(json.fr)) || Number(json.fr) <= 0 || Number(json.fr) > 120 ||
      !Number.isFinite(Number(json.ip)) || !Number.isFinite(Number(json.op)) ||
      Number(json.op) <= Number(json.ip) || Number(json.op) - Number(json.ip) > 10000 ||
      !Array.isArray(json.layers) || json.layers.length > 2000 ||
      (json.assets && (!Array.isArray(json.assets) || json.assets.length > 2000))) {
    throw new Error('ساختار انیمیشن معتبر نیست: ' + name);
  }
  // Telegram TGS is vector-only. Reject image assets with paths/data URLs so a
  // crafted Lottie file cannot make the renderer fetch arbitrary external resources.
  if (Array.isArray(json.assets) && json.assets.some((asset) => asset && typeof asset === 'object' &&
      !Array.isArray(asset) && typeof asset.p === 'string' && asset.p.trim())) {
    throw new Error('فایل TGS شامل منبع تصویر خارجی یا تعبیه‌شده است و پشتیبانی نمی‌شود: ' + name);
  }
  // Iterative traversal avoids recursive stack overflow on hostile/deep JSON.
  const stack = [{ value: json, depth: 0 }];
  let nodes = 0;
  while (stack.length) {
    const { value, depth } = stack.pop();
    if (depth > 80 || ++nodes > 250000) throw new Error('ساختار انیمیشن بیش از حد پیچیده است: ' + name);
    if (!value || typeof value !== 'object') continue;
    if (Array.isArray(value)) {
      if (value.length > 100000) throw new Error('آرایه بیش از حد بزرگ است: ' + name);
      for (let i = 0; i < value.length; i++) stack.push({ value: value[i], depth: depth + 1 });
    } else {
      for (const key of Object.keys(value)) {
        const child = value[key];
        if (key === '__proto__' || key === 'prototype' || key === 'constructor') throw new Error('کلید ناامن در فایل TGS شناسایی شد: ' + name);
        // Expressions are outside Telegram's TGS subset and must not be evaluated.
        if (key === 'x' && typeof child === 'string' && child.trim()) throw new Error('عبارت اجرایی در فایل TGS پشتیبانی نمی‌شود: ' + name);
        stack.push({ value: child, depth: depth + 1 });
      }
    }
  }
}

export async function readPack(arrayBuffer) {
  if (!(arrayBuffer instanceof ArrayBuffer) || arrayBuffer.byteLength < 22 || arrayBuffer.byteLength > MAX_PACK_BYTES) {
    throw new Error('حجم یا ساختار فایل ZIP معتبر نیست');
  }
  const zip = await JSZip.loadAsync(arrayBuffer);
  const entries = [];
  if (Object.keys(zip.files).length > 5000) throw new Error('تعداد ورودی‌های داخل ZIP بیش از حد مجاز است');
  const names = Object.keys(zip.files).filter((n) => !zip.files[n].dir && /\.tgs$/i.test(n) && !/(^|\/)__MACOSX\//.test(n)).sort();
  if (!names.length) throw new Error('هیچ فایل .tgs داخل زیپ پیدا نشد');
  if (names.length > MAX_TGS_FILES) throw new Error('بیشتر از ۲۰۰ فایل داخل زیپ است');
  let totalUncompressed = 0, totalActualBytes = 0;
  for (const n of names) {
    const parts = n.split('/');
    if (n.length > 240 || n.startsWith('/') || n.includes('\\') || n.includes(':') ||
        /[\u0000-\u001f]/.test(n) || parts.some((p) => p === '..' || p === '.')) {
      throw new Error('نام فایل نامعتبر است: ' + n.slice(0, 80));
    }
    const file = zip.files[n];
    const declaredZipSize = Number(file?._data?.uncompressedSize || 0);
    if (declaredZipSize > MAX_TGS_BYTES + 64) throw new Error('فایل TGS فشرده‌شده بیش از حد بزرگ است: ' + n);
    const raw = new Uint8Array(await file.async('uint8array'));
    if (raw.byteLength < 18 || raw[0] !== 0x1f || raw[1] !== 0x8b) throw new Error('فایل gzip معتبر نیست: ' + n);
    const gzipSize = (raw[raw.length - 4] | (raw[raw.length - 3] << 8) | (raw[raw.length - 2] << 16) | (raw[raw.length - 1] << 24)) >>> 0;
    if (gzipSize > MAX_TGS_BYTES) throw new Error('فایل خیلی بزرگ است: ' + n);
    totalUncompressed += gzipSize;
    if (totalUncompressed > MAX_TOTAL_TGS_BYTES) throw new Error('حجم مجموع فایل‌های TGS بیش از حد مجاز است');
    const txt = gunzipLimited(raw, n, MAX_TGS_BYTES);
    const actualBytes = new TextEncoder().encode(txt).byteLength;
    if (actualBytes > MAX_TGS_BYTES) throw new Error('فایل خیلی بزرگ است: ' + n);
    totalActualBytes += actualBytes;
    if (totalActualBytes > MAX_TOTAL_TGS_BYTES) throw new Error('حجم مجموع فایل‌های TGS بیش از حد مجاز است');
    let json;
    try { json = JSON.parse(txt); } catch { throw new Error('ساختار JSON فایل TGS خراب است: ' + n); }
    validateLottieJson(json, n);
    entries.push({ name: n, text: txt, json });
  }
  return entries;
}

// ---- rendering with lottie-web canvas ----
export function renderFrame(json, frame, size = 256, bg = '#6e6e78') {
  const w = Number(json?.w), h = Number(json?.h);
  if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0 || w > 4096 || h > 4096) throw new Error('ابعاد انیمیشن معتبر نیست');
  const scale = size / Math.max(w, h);
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.min(1024, Math.round(w * scale)));
  canvas.height = Math.max(1, Math.min(1024, Math.round(h * scale)));
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('مرورگر امکان ساخت پیش‌نمایش را ندارد');
  const anim = lottie.loadAnimation({ renderer: 'canvas', loop: false, autoplay: false, animationData: JSON.parse(JSON.stringify(json)), rendererSettings: { context: ctx, clearCanvas: true, preserveAspectRatio: 'xMidYMid meet' } });
  try {
    anim.resize?.();
    const op = Number.isFinite(Number(json.op)) ? Number(json.op) : 1;
    const f = Math.min(Math.max(0, Number(frame) || 0), Math.max(0, op - 1));
    anim.goToAndStop(f, true);
    const out = document.createElement('canvas'); out.width = canvas.width; out.height = canvas.height;
    const o = out.getContext('2d');
    if (!o) throw new Error('ساخت تصویر خروجی ممکن نشد');
    o.fillStyle = bg; o.fillRect(0, 0, out.width, out.height); o.drawImage(canvas, 0, 0);
    return out;
  } finally { try { anim.destroy(); } catch {} }
}
const jpeg = (c, q = 0.64) => c.toDataURL('image/jpeg', q);

export async function analyse(entries, onProgress = () => {}) {
  const bySig = new Map();
  for (const e of entries) {
    let blocks = [];
    try { blocks = findBlocks(e.json); } catch (err) { console.warn('findBlocks', e.name, err); }
    const seen = new Set();
    for (const b of blocks) {
      let info; try { info = blockInfo(b); } catch { continue; }
      if (![info.bb.w, info.bb.h, info.bb.cx, info.bb.cy].every(Number.isFinite) || info.bb.w < 1 || info.bb.h < 1) continue;
      if (!bySig.has(info.sig)) bySig.set(info.sig, { sig: info.sig, files: 0, shapes: info.shapes, verts: info.verts, w: info.bb.w, h: info.bb.h, fill: info.fill, block: b });
      if (!seen.has(info.sig)) { seen.add(info.sig); bySig.get(info.sig).files++; }
    }
  }
  let cands = [...bySig.values()].sort((a, b) => b.verts - a.verts).slice(0, 24);
  const images = [];
  // frame pictures: up to 4 structurally different files, 3 frames each
  const picked = [], sigs = new Set();
  for (const e of entries) { const k = JSON.stringify([e.json.layers?.length, (e.json.assets || []).length, e.text.length >> 6]); if (!sigs.has(k)) { sigs.add(k); picked.push(e); } if (picked.length >= 4) break; }
  for (const e of picked) for (const f of [0, Math.floor((e.json.op || 60) * 0.35), Math.floor((e.json.op || 60) * 0.7)]) { images.push(jpeg(renderFrame(e.json, f, 224))); }
  const frameImages = images.length;
  for (const c of cands) {
    onProgress('candidate ' + c.sig);
    let cv; try { cv = renderFrame(blockToLottie(c.block), 0, 180, '#ffffff'); } catch (err) { console.warn('cand render', err); cv = null; }
    c.img = images.length; images.push(cv ? jpeg(cv, 0.68) : images[0]);
  }
  return { cands, images, frameImages };
}


// Some packs ship with one tile whose window offset is wrong (banner is cut). Detect + fix: root precomp x must step evenly.
export function fixTileOffsets(entries) {
  const tiles = [];
  for (const e of entries) {
    const l = e.json.layers?.length === 1 ? e.json.layers[0] : null;
    const p = l?.ks?.p;
    if (!l || l.ty !== 0 || !p || p.a === 1 || !Array.isArray(p.k) || p.k.length < 2 || !Number.isFinite(Number(p.k[0]))) continue;
    tiles.push({ entry: e, x: Number(p.k[0]) });
  }
  if (tiles.length < 4) return [];
  const rows = tiles.map((t) => t.x);
  const diffs = rows.slice(1).map((v, i) => v - rows[i]).sort((a, b) => a - b);
  const mid = Math.floor(diffs.length / 2);
  const step = diffs.length % 2 ? diffs[mid] : (diffs[mid - 1] + diffs[mid]) / 2;
  if (!Number.isFinite(step) || Math.abs(Math.abs(step) - 512) > 2) return [];
  const bases = rows.map((v, k) => v - k * step).sort((a, b) => a - b);
  const base = bases[Math.floor(bases.length / 2)];
  const changes = tiles.map((t, k) => ({ ...t, want: base + k * step })).filter((t) => Math.abs(t.x - t.want) > 1.5);
  if (!changes.length || changes.length > Math.ceil(tiles.length / 3)) return [];
  for (const t of changes) {
    t.entry.json.layers[0].ks.p.k[0] = t.want;
    t.entry.text = JSON.stringify(t.entry.json);
  }
  return changes.map((t) => t.entry.name);
}

// ---- build ----
function parseList(s) { return String(s || '').split(/[\s,،;]+/).map((x) => x.trim()).filter(Boolean); }

export async function build({ entries, plan, settings, logoFile, fontFile, onProgress = () => {} }) {
  const fixedTiles = settings.fixTiles === false ? [] : fixTileOffsets(entries);
  const roleBySig = new Map(plan.roles.map((r) => [r.sig, r.role]));
  const removeSet = new Set(parseList(settings.remove).map((x) => x.replace(/\.tgs$/i, '').replace(/^0+(?=\d)/, '')));
  const stripNum = (n) => n.split('/').pop().replace(/\.tgs$/i, '').replace(/^0+(?=\d)/, '');
  const traceCache = new Map();
  const want = {
    brand_text: settings.brand?.trim() ? () => traceText(settings.brand.trim(), { fontKey: settings.font || 'auto', customFile: fontFile, italic: settings.italic ? 0.2 : 0, tol: 0.6 }) : null,
    sold_text: settings.soldText?.trim() ? () => traceText(settings.soldText.trim(), { fontKey: settings.soldFont || 'auto', customFile: fontFile, italic: 0, tol: 0.6 }) : null,
    logo: logoFile ? () => traceImage(logoFile, { invert: !!settings.logoInvert, tol: 0.6 })
      : (settings.logoText?.trim() ? () => traceText(settings.logoText.trim(), { fontKey: settings.font || 'auto', customFile: fontFile, italic: settings.italic ? 0.22 : 0, tol: 0.5 }) : null),
  };
  const scaleOf = { brand_text: (settings.brandScale ?? 100) / 100, sold_text: (settings.soldScale ?? 100) / 100, logo: (settings.logoScale ?? 100) / 100 };
  async function traced(role, tolMul) {
    const key = role + ':' + tolMul;
    if (!traceCache.has(key)) {
      // tolMul > 1 -> coarser curves (smaller file)
      traceCache.set(key, await (async () => {
        const fn = want[role];
        const r = await fn();
        return r;
      })());
    }
    return traceCache.get(key);
  }
  const out = [], report = [], seenHash = new Map();
  let i = 0;
  for (const e of entries) {
    i++; onProgress(`ساخت ${i}/${entries.length}`);
    const num = stripNum(e.name);
    if (removeSet.has(num)) { report.push({ name: e.name, skipped: 'حذف شد (لیست شما)' }); continue; }
    if (settings.dedupe) {
      const h = await sha1hex(e.text);
      if (seenHash.has(h)) { report.push({ name: e.name, skipped: 'تکراری با ' + seenHash.get(h) }); continue; }
      seenHash.set(h, e.name);
    }
    let result = null;
    for (const tolStep of [0, 1, 2]) {
      const j = JSON.parse(e.text);
      const blocks = findBlocks(j);
      let changed = 0;
      for (const b of blocks) {
        let sig; try { sig = blockInfo(b).sig; } catch { continue; }
        const role = roleBySig.get(sig);
        if (!role || !want[role]) continue;
        const t = await traced(role, 0);
        const nd = tolStep === 0 ? undefined : tolStep === 1 ? 1 : 0;
        replaceBlock(b, t, { role, scale: scaleOf[role], nd });
        changed++;
      }
      const bytes = pako.gzip(JSON.stringify(j), { level: 9 });
      const errs = checkTgs(j, bytes.length);
      result = { bytes, errs, changed };
      if (!errs.some((x) => x.startsWith('size'))) break;
    }
    if (result.errs.length) {
      report.push({ name: e.name, skipped: 'خروجی با محدودیت‌های TGS سازگار نیست: ' + result.errs.join('، '), errs: result.errs, size: result.bytes.length });
      continue;
    }
    out.push({ name: e.name, ...result });
    report.push({ name: e.name, changed: result.changed, size: result.bytes.length, errs: [] });
  }
  if (!out.length) throw new Error('هیچ فایل معتبر برای خروجی باقی نماند؛ متن یا اندازه لوگو را کوچک‌تر کن و دوباره تلاش کن');
  const zip = new JSZip();
  for (const o of out) zip.file(o.name, o.bytes);
  const blob = await zip.generateAsync({ type: 'blob', compression: 'DEFLATE', compressionOptions: { level: 6 } });
  return { blob, report, files: out, fixedTiles };
}

// preview sheet: rows of tiles (cols = 8), numbered
export async function previewSheet(files, cols = 8, tile = 140) {
  if (!Array.isArray(files) || !files.length) return null;
  const rows = Math.ceil(files.length / cols), W = Math.min(cols, files.length) * tile, H = rows * tile;
  const sheet = document.createElement('canvas'); sheet.width = W; sheet.height = H;
  const ctx = sheet.getContext('2d');
  if (!ctx) return null;
  ctx.fillStyle = '#6e6e78'; ctx.fillRect(0, 0, W, H);
  for (let k = 0; k < files.length; k++) {
    const o = files[k];
    const json = JSON.parse(pako.ungzip(o.bytes, { to: 'string' }));
    const fr = Math.floor((Number(json.op) || 60) * 0.7);
    const c = renderFrame(json, fr, tile);
    const x = (k % cols) * tile, y = Math.floor(k / cols) * tile;
    ctx.drawImage(c, x, y, tile, tile);
    ctx.fillStyle = 'rgba(0,0,0,.7)'; ctx.fillRect(x + 1, y + 1, 30, 14); ctx.fillStyle = '#ffe600'; ctx.font = '11px sans-serif';
    ctx.fillText(String(o.name || '').split('/').pop().replace(/\.tgs$/i, '').slice(0, 18), x + 4, y + 12);
  }
  return new Promise((resolve) => sheet.toBlob(resolve, 'image/png'));
}
