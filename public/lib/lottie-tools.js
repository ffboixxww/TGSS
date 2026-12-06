// Lottie analysis + editing helpers (runs in the browser).
// Port of the Python pipeline: find text/logo "blocks", read them in their own local frame,
// replace their shapes with new bezier curves, keep fills/strokes/animations untouched.

export const hashSig = (arr) => { let h = 2166136261; for (const x of arr.join(',')) { h ^= x.charCodeAt(0); h = Math.imul(h, 16777619) >>> 0; } return h.toString(36); };

const kv = (t, k, d) => { const v = t?.[k]; if (!v || typeof v !== 'object') return d; if (v.a === 1) throw new Error('animated transform'); return v.k; };
export function trApply(tr, p) {
  const a = kv(tr, 'a', [0, 0]), s = kv(tr, 's', [100, 100]), pp = kv(tr, 'p', [0, 0]);
  let r = kv(tr, 'r', 0); if (Array.isArray(r)) r = r[0];
  const x = (p[0] - a[0]) * s[0] / 100, y = (p[1] - a[1]) * s[1] / 100;
  const c = Math.cos(r * Math.PI / 180), sn = Math.sin(r * Math.PI / 180);
  return [x * c - y * sn + pp[0], x * sn + y * c + pp[1]];
}
export function sverts(sh) {
  const k = sh.ks; let v = k.k; if (k.a === 1) v = k.k[0].s;
  return Array.isArray(v) ? v[0] : v;
}
const trOf = (g) => g.it.find((x) => x.ty === 'tr');
export function flatSig(g, depth = 0) {
  if (depth > 64) throw new Error('Lottie group nesting is too deep');
  const out = [];
  for (const x of (Array.isArray(g?.it) ? g.it : [])) {
    if (x.ty === 'sh') out.push(sverts(x).v.length);
    else if (x.ty === 'gr') out.push(...flatSig(x, depth + 1));
  }
  return out;
}
export function collectPts(items, chain = []) {
  if (chain.length > 64) throw new Error('Lottie transform nesting is too deep');
  const pts = [];
  for (const g of (Array.isArray(items) ? items : [])) {
    if (g.ty === 'sh') {
      for (const p of sverts(g).v) { let q = p; for (let i = chain.length - 1; i >= 0; i--) q = trApply(chain[i], q); pts.push(q); }
    } else if (g.ty === 'gr') pts.push(...collectPts(g.it, [...chain, trOf(g)]));
  }
  return pts;
}
const bbox = (pts) => {
  if (!Array.isArray(pts) || !pts.length) return { x0: 0, y0: 0, x1: 0, y1: 0, w: 0, h: 0, cx: 0, cy: 0 };
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const p of pts) {
    const x = Number(p?.[0]), y = Number(p?.[1]);
    if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
    if (x < x0) x0 = x; if (y < y0) y0 = y; if (x > x1) x1 = x; if (y > y1) y1 = y;
  }
  if (![x0, y0, x1, y1].every(Number.isFinite)) return { x0: 0, y0: 0, x1: 0, y1: 0, w: 0, h: 0, cx: 0, cy: 0 };
  return { x0, y0, x1, y1, w: x1 - x0, h: y1 - y0, cx: (x0 + x1) / 2, cy: (y0 + y1) / 2 };
};

export function allShapeLists(j) {
  const out = [];
  const walkLayers = (layers, where) => { for (const l of layers || []) if (l.shapes) out.push({ shapes: l.shapes, where: where + '/L' + l.ind }); };
  walkLayers(j.layers, 'root');
  for (const a of j.assets || []) walkLayers(a.layers, a.id);
  return out;
}

// find candidate blocks: deepest group of a same-signature chain that holds direct shapes
export function findBlocks(j) {
  const found = [];
  const ok = (g) => { const s = flatSig(g); return s.length >= 2 || s.reduce((a, b) => a + b, 0) >= 12; };
  const visit = (g, list, where) => {
    if (g.ty !== 'gr') return;
    let sig; try { sig = flatSig(g); } catch { return; }
    if (!sig.length) return;
    const direct = g.it.some((x) => x.ty === 'sh');
    let sameChild = [];
    try { sameChild = g.it.filter((x) => x.ty === 'gr' && flatSig(x).join() === sig.join()); }
    catch { return; }
    if (sameChild.length) return visit(sameChild[0], list, where);
    if (direct && ok(g)) { found.push({ g, list, sig, where }); return; }
    for (const c of g.it) if (c.ty === 'gr') visit(c, list, where);
  };
  for (const { shapes, where } of allShapeLists(j)) for (const g of shapes) visit(g, shapes, where);
  return found;
}

export function blockInfo(b) {
  const items = b.g.it.filter((x) => x.ty === 'sh' || x.ty === 'gr');
  const bb = bbox(collectPts(items));
  const fl = b.g.it.find((x) => x.ty === 'fl'); let fill = '';
  const col = (o) => { const c = o?.c?.k; return Array.isArray(c) && typeof c[0] === 'number' ? c.slice(0, 3).map((v) => Math.round(v * 255)).join(',') : ''; };
  if (fl) fill = col(fl);
  return { sig: hashSig(b.sig), shapes: b.sig.length, verts: b.sig.reduce((a, c) => a + c, 0), bb, fill };
}

// ---- curves -> lottie shapes ----
// curve = {v:[[x,y]..], i:[..], o:[..]} in curve space; map P: [x,y]->[x,y]
export function bezierShape(cu, nd = 1) {
  const r = (n) => +n.toFixed(nd);
  return { ty: 'sh', nm: 't', ks: { a: 0, k: { c: true, v: cu.v.map((p) => [r(p[0]), r(p[1])]), i: cu.i.map((p) => [r(p[0]), r(p[1])]), o: cu.o.map((p) => [r(p[0]), r(p[1])]) } } };
}
// replace block content with traced paths. paths: array of {v,i,o} in a normalised box (w,h) centred at (0,0) with unit scale pixels
export function replaceBlock(b, traced, opts) {
  const items = b.g.it.filter((x) => x.ty === 'sh' || x.ty === 'gr');
  const bb = bbox(collectPts(items));
  const { role, scale = 1, nd } = opts;
  if (![bb.w, bb.h, bb.cx, bb.cy, traced?.w, traced?.h].every(Number.isFinite) ||
      bb.w < 1 || bb.h < 1 || traced.w <= 0 || traced.h <= 0 || !Array.isArray(traced.paths) || !traced.paths.length) {
    throw new Error('ابعاد یا مسیرهای جایگزین معتبر نیستند');
  }
  const aspect = traced.w / traced.h;
  let w, h;
  if (role === 'logo') { const k = Math.min(bb.w / traced.w, Math.max(bb.h, bb.w * 0.55) / traced.h) * scale; w = traced.w * k; h = traced.h * k; }
  else {
    const wmax = (role === 'brand_text' ? 1.45 : 1.0) * bb.w * scale, hmax = bb.h * scale;
    const k = Math.min(wmax / traced.w, hmax / traced.h); w = traced.w * k; h = traced.h * k;
  }
  const s = w / traced.w;
  const d = nd ?? (Math.max(bb.w, bb.h) < 60 ? 2 : 1);
  const P = (p) => [(p[0] - traced.w / 2) * s + bb.cx, (p[1] - traced.h / 2) * s + bb.cy];
  const shapes = traced.paths.map((cu) => bezierShape({ v: cu.v.map(P), i: cu.i.map((q) => [q[0] * s, q[1] * s]), o: cu.o.map((q) => [q[0] * s, q[1] * s]) }, d));
  b.g.it = [...shapes, ...b.g.it.filter((x) => x.ty !== 'sh' && x.ty !== 'gr')];
  for (const x of b.g.it) if (x.ty === 'fl') x.r = 2;
  return { w, h, aspect };
}

// ---- telegram sanity checks ----
export function checkTgs(j, bytes) {
  const errs = [];
  if (bytes > 65536) errs.push(`size ${bytes} > 65536`);
  if (j.w !== 512 || j.h !== 512) errs.push(`canvas ${j.w}x${j.h} (must be 512x512)`);
  if ((j.assets || []).some((a) => a.p || a.u)) errs.push('contains raster image asset');
  const hasImg = (ls) => (ls || []).some((l) => l.ty === 2);
  if (hasImg(j.layers) || (j.assets || []).some((a) => hasImg(a.layers))) errs.push('contains image layer');
  return errs;
}

// ---- render a single block alone (picture for the AI) ----
export function blockToLottie(b, pad = 0.08) {
  const items = b.g.it.filter((x) => x.ty === 'sh' || x.ty === 'gr');
  const bb = bbox(collectPts(items));
  const k = 220 / Math.max(bb.w, bb.h, 1);
  const W = Math.round(bb.w * k + 24), H = Math.round(bb.h * k + 24);
  const copy = JSON.parse(JSON.stringify(b.g));
  copy.it = copy.it.filter((x) => x.ty !== 'st');
  for (const x of copy.it) if (x.ty === 'fl') { x.c = { a: 0, k: [0, 0, 0, 1] }; x.o = { a: 0, k: 100 }; x.r = 2; }
  if (!copy.it.some((x) => x.ty === 'fl')) copy.it.splice(copy.it.findIndex((x) => x.ty === 'tr'), 0, { ty: 'fl', c: { a: 0, k: [0, 0, 0, 1] }, o: { a: 0, k: 100 }, r: 2 });
  let tr = copy.it.find((x) => x.ty === 'tr');
  if (!tr) { tr = { ty: 'tr', nm: 'tr' }; copy.it.push(tr); }
  Object.assign(tr, { p: { a: 0, k: [0, 0] }, a: { a: 0, k: [0, 0] }, s: { a: 0, k: [100, 100] }, r: { a: 0, k: 0 }, o: { a: 0, k: 100 } });
  const wrap = { ty: 'gr', nm: 'w', it: [copy, { ty: 'tr', p: { a: 0, k: [W / 2 - bb.cx * k, H / 2 - bb.cy * k] }, a: { a: 0, k: [0, 0] }, s: { a: 0, k: [k * 100, k * 100] }, r: { a: 0, k: 0 }, o: { a: 0, k: 100 } }] };
  return { v: '5.5.2', fr: 30, ip: 0, op: 2, w: W, h: H, layers: [{ ddd: 0, ind: 1, ty: 4, nm: 'x', sr: 1, ks: { o: { a: 0, k: 100 }, r: { a: 0, k: 0 }, p: { a: 0, k: [0, 0, 0] }, a: { a: 0, k: [0, 0, 0] }, s: { a: 0, k: [100, 100, 100] } }, ao: 0, shapes: [wrap], ip: 0, op: 2, st: 0, bm: 0 }] };
}

// ---- svg path -> curves ----
export function svgPathToCurves(d) {
  if (typeof d !== 'string' || d.length > 500000) throw new Error('SVG path is too large');
  const toks = d.match(/[a-zA-Z]|-?\d*\.?\d+(?:e[-+]?\d+)?/g) || [];
  if (toks.length > 100000) throw new Error('SVG path has too many commands');
  const curves = []; let cur = null, x = 0, y = 0, sx = 0, sy = 0, cmd = '', i = 0;
  const num = () => parseFloat(toks[i++]);
  const addPt = (px, py) => { cur.v.push([px, py]); cur.i.push([0, 0]); cur.o.push([0, 0]); };
  const close = () => {
    if (!cur) return;
    // drop duplicated closing vertex
    const n = cur.v.length;
    if (n > 1 && Math.abs(cur.v[n - 1][0] - cur.v[0][0]) < 1e-6 && Math.abs(cur.v[n - 1][1] - cur.v[0][1]) < 1e-6) {
      const inn = cur.i[n - 1]; cur.v.pop(); cur.i.pop(); cur.o.pop(); cur.i[0] = [inn[0] + cur.v[0][0] - cur.v[0][0], inn[1]];
    }
    // convert absolute handle storage to relative (done at push time)
    curves.push(cur); cur = null;
  };
  while (i < toks.length) {
    if (/[a-zA-Z]/.test(toks[i])) cmd = toks[i++];
    const rel = cmd === cmd.toLowerCase();
    switch (cmd.toUpperCase()) {
      case 'M': { let nx = num(), ny = num(); if (rel) { nx += x; ny += y; } close(); cur = { v: [], i: [], o: [] }; addPt(nx, ny); x = sx = nx; y = sy = ny; cmd = rel ? 'l' : 'L'; break; }
      case 'L': { let nx = num(), ny = num(); if (rel) { nx += x; ny += y; } addPt(nx, ny); x = nx; y = ny; break; }
      case 'H': { let nx = num(); if (rel) nx += x; addPt(nx, y); x = nx; break; }
      case 'V': { let ny = num(); if (rel) ny += y; addPt(x, ny); y = ny; break; }
      case 'C': {
        let a = num(), b = num(), c = num(), d2 = num(), e = num(), f = num();
        if (rel) { a += x; b += y; c += x; d2 += y; e += x; f += y; }
        const last = cur.v.length - 1; cur.o[last] = [a - x, b - y];
        addPt(e, f); cur.i[cur.v.length - 1] = [c - e, d2 - f]; x = e; y = f; break;
      }
      case 'Z': { i += 0; close(); x = sx; y = sy; if (i < toks.length && !/[a-zA-Z]/.test(toks[i])) cmd = 'L'; break; }
      default: throw new Error('unsupported svg command ' + cmd);
    }
  }
  close();
  return curves;
}
