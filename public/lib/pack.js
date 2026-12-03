// Pack-level pipeline: read zip -> analyse (candidates + pictures) ; build zip from AI plan.
import { findBlocks, blockInfo, blockToLottie, replaceBlock, checkTgs } from './lottie-tools.js';
import { traceText, traceImage } from './trace.js';

const te = new TextEncoder();
export async function sha1hex(str) {
  const h = await crypto.subtle.digest('SHA-1', te.encode(str));
  return [...new Uint8Array(h)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export async function readPack(arrayBuffer) {
  const zip = await JSZip.loadAsync(arrayBuffer);
  const entries = [];
  const names = Object.keys(zip.files).filter((n) => !zip.files[n].dir && /\.tgs$/i.test(n) && !/(^|\/)__MACOSX\//.test(n)).sort();
  if (!names.length) throw new Error('هیچ فایل .tgs داخل زیپ پیدا نشد');
  if (names.length > 200) throw new Error('بیشتر از ۲۰۰ فایل داخل زیپ است');
  for (const n of names) {
    if (/\.\.|^\//.test(n)) throw new Error('نام فایل نامعتبر: ' + n);
    const raw = new Uint8Array(await zip.files[n].async('uint8array'));
    let txt;
    try { txt = pako.ungzip(raw, { to: 'string' }); } catch { throw new Error('فایل gzip معتبر نیست: ' + n); }
    if (txt.length > 4_000_000) throw new Error('فایل خیلی بزرگ است: ' + n);
    entries.push({ name: n, text: txt, json: JSON.parse(txt) });
  }
  return entries;
}

// ---- rendering with lottie-web canvas ----
export function renderFrame(json, frame, size = 256, bg = '#6e6e78') {
  const canvas = document.createElement('canvas'); canvas.width = json.w ? Math.round(size * json.w / Math.max(json.w, json.h)) : size; canvas.height = json.h ? Math.round(size * json.h / Math.max(json.w, json.h)) : size;
  const ctx = canvas.getContext('2d');
  const anim = lottie.loadAnimation({ renderer: 'canvas', loop: false, autoplay: false, animationData: JSON.parse(JSON.stringify(json)), rendererSettings: { context: ctx, clearCanvas: true, preserveAspectRatio: 'xMidYMid meet' } });
  anim.resize?.();
  const f = Math.min(Math.max(0, frame), Math.max(0, (json.op || 1) - 1));
  anim.goToAndStop(f, true);
  const out = document.createElement('canvas'); out.width = canvas.width; out.height = canvas.height;
  const o = out.getContext('2d'); o.fillStyle = bg; o.fillRect(0, 0, out.width, out.height); o.drawImage(canvas, 0, 0);
  anim.destroy();
  return out;
}
const jpeg = (c, q = 0.72) => c.toDataURL('image/jpeg', q);

export async function analyse(entries, onProgress = () => {}) {
  const bySig = new Map();
  for (const e of entries) {
    let blocks = [];
    try { blocks = findBlocks(e.json); } catch (err) { console.warn('findBlocks', e.name, err); }
    const seen = new Set();
    for (const b of blocks) {
      let info; try { info = blockInfo(b); } catch { continue; }
      if (!isFinite(info.bb.w) || info.bb.w < 1) continue;
      if (!bySig.has(info.sig)) bySig.set(info.sig, { sig: info.sig, files: 0, shapes: info.shapes, verts: info.verts, w: info.bb.w, h: info.bb.h, fill: info.fill, block: b });
      if (!seen.has(info.sig)) { seen.add(info.sig); bySig.get(info.sig).files++; }
    }
  }
  let cands = [...bySig.values()].sort((a, b) => b.verts - a.verts).slice(0, 24);
  const images = [];
  // frame pictures: up to 4 structurally different files, 3 frames each
  const picked = [], sigs = new Set();
  for (const e of entries) { const k = JSON.stringify([e.json.layers?.length, (e.json.assets || []).length, e.text.length >> 6]); if (!sigs.has(k)) { sigs.add(k); picked.push(e); } if (picked.length >= 4) break; }
  for (const e of picked) for (const f of [0, Math.floor((e.json.op || 60) * 0.35), Math.floor((e.json.op || 60) * 0.7)]) { images.push(jpeg(renderFrame(e.json, f, 256))); }
  const frameImages = images.length;
  for (const c of cands) {
    onProgress('candidate ' + c.sig);
    let cv; try { cv = renderFrame(blockToLottie(c.block), 0, 200, '#ffffff'); } catch (err) { console.warn('cand render', err); cv = null; }
    c.img = images.length; images.push(cv ? jpeg(cv, 0.8) : images[0]);
  }
  return { cands, images, frameImages };
}


// Some packs ship with one tile whose window offset is wrong (banner is cut). Detect + fix: root precomp x must step evenly.
export function fixTileOffsets(entries) {
  const rows = [];
  for (const e of entries) {
    const l = e.json.layers?.length === 1 ? e.json.layers[0] : null;
    const p = l?.ks?.p;
    if (!l || l.ty !== 0 || !p || p.a === 1 || !Array.isArray(p.k)) return [];
    rows.push(p.k[0]);
  }
  if (rows.length < 4) return [];
  const diffs = rows.slice(1).map((v, i) => v - rows[i]).sort((a, b) => a - b);
  const step = diffs[Math.floor(diffs.length / 2)];
  if (Math.abs(Math.abs(step) - 512) > 2) return [];
  const bases = rows.map((v, k) => v - k * step).sort((a, b) => a - b);
  const base = bases[Math.floor(bases.length / 2)];
  const fixed = [];
  entries.forEach((e, k) => {
    const want = base + k * step;
    if (Math.abs(rows[k] - want) > 1.5) {
      if (fixed.length >= Math.ceil(rows.length / 3)) return;
      e.json.layers[0].ks.p.k[0] = want; e.text = JSON.stringify(e.json); fixed.push(e.name);
    }
  });
  return fixed;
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
    out.push({ name: e.name, ...result });
    report.push({ name: e.name, changed: result.changed, size: result.bytes.length, errs: result.errs });
  }
  if (!out.length) throw new Error('هیچ فایلی برای خروجی نمانده');
  const zip = new JSZip();
  for (const o of out) zip.file(o.name, o.bytes);
  const blob = await zip.generateAsync({ type: 'blob', compression: 'DEFLATE', compressionOptions: { level: 6 } });
  return { blob, report, files: out, fixedTiles };
}

// preview sheet: rows of tiles (cols = 8), numbered
export async function previewSheet(files, cols = 8, tile = 140) {
  const jsons = files.map((f) => ({ name: f.name, json: JSON.parse(pako.ungzip(f.bytes, { to: 'string' })) }));
  const rows = Math.ceil(jsons.length / cols), W = Math.min(cols, jsons.length) * tile, H = rows * tile;
  const sheet = document.createElement('canvas'); sheet.width = W; sheet.height = H;
  const ctx = sheet.getContext('2d'); ctx.fillStyle = '#6e6e78'; ctx.fillRect(0, 0, W, H);
  jsons.forEach((o, k) => {
    const fr = Math.floor((o.json.op || 60) * 0.7);
    const c = renderFrame(o.json, fr, tile);
    const x = (k % cols) * tile, y = Math.floor(k / cols) * tile;
    ctx.drawImage(c, x, y, tile, tile);
    ctx.fillStyle = 'rgba(0,0,0,.7)'; ctx.fillRect(x + 1, y + 1, 30, 14); ctx.fillStyle = '#ffe600'; ctx.font = '11px sans-serif';
    ctx.fillText(o.name.split('/').pop().replace('.tgs', ''), x + 4, y + 12);
  });
  return new Promise((res) => sheet.toBlob(res, 'image/png'));
}
