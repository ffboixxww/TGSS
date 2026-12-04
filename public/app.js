import { readPack, analyse, build, previewSheet } from './lib/pack.js';

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fa = (n) => Number(n).toLocaleString('fa-IR');

// ---------- tiny IndexedDB key/value ----------
const idb = (() => {
  let p;
  const open = () => (p ||= new Promise((res, rej) => {
    const r = indexedDB.open('emoji-rebrander', 1);
    r.onupgradeneeded = () => r.result.createObjectStore('kv');
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  }));
  const tx = async (mode, fn) => {
    const db = await open();
    return new Promise((res, rej) => {
      const t = db.transaction('kv', mode), q = fn(t.objectStore('kv'));
      t.oncomplete = () => res(q?.result);
      t.onerror = () => rej(t.error);
      t.onabort = () => rej(t.error || new Error('IndexedDB transaction aborted'));
    });
  };
  return {
    get: (k) => tx('readonly', (s) => s.get(k)),
    set: (k, v) => tx('readwrite', (s) => s.put(v, k)),
    del: (k) => tx('readwrite', (s) => s.delete(k)),
    keys: () => tx('readonly', (s) => s.getAllKeys()),
  };
})();

// ---------- shared helpers come from entry.js ----------
let ctx = null;
const api = (...a) => ctx.api(...a);
const toast = (t) => ctx.toast(t);

// ---------- state ----------
let me = null, offset = 0;           // offset = server time - local time (ms)
let jobs = [], jobsKey = 'jobs';
const ui = new Map();                // id -> {text, building, tried}
const previewUrls = new Map();
let building = false, tickTimer = null, pollTimer = null, retentionTimer = null;
const loadJobs = () => { try { const v = JSON.parse(localStorage.getItem(jobsKey) || '[]'); return Array.isArray(v) ? v : []; } catch { return []; } };
const saveJobs = () => { try { localStorage.setItem(jobsKey, JSON.stringify(jobs)); } catch {} };
const nowSec = () => (Date.now() + offset) / 1000;
const DAY_SEC = 86400;

async function deleteLocalArtifacts(id) {
  for (const k of ['pack', 'logo', 'font', 'result']) {
    try { await idb.del(`${id}:${k}`); } catch {}
  }
  try { await idb.del(`meta:${id}`); } catch {}
  const oldUrl = previewUrls.get(id);
  if (oldUrl) { URL.revokeObjectURL(oldUrl); previewUrls.delete(id); }
}

// Browser-only originals/results are removed after 24h too. Server/D1 cleanup is authoritative.
async function pruneExpiredLocalJobs() {
  const cutoff = nowSec() - DAY_SEC;
  const expiredIds = new Set();
  for (const j of jobs) {
    const raw = Number(j.created_at || 0);
    const createdSec = raw > 1e12 ? raw / 1000 : (raw || Number(j.created || 0) / 1000);
    if (createdSec > 0 && createdSec <= cutoff) expiredIds.add(j.id);
  }
  // Also find expired artifacts whose localStorage job-list entry was cleared.
  try {
    const keys = await idb.keys();
    for (const key of keys) {
      if (typeof key !== 'string' || !key.startsWith('meta:')) continue;
      const meta = await idb.get(key);
      const raw = Number(meta?.created_at || 0);
      const createdSec = raw > 1e12 ? raw / 1000 : raw;
      if (createdSec > 0 && createdSec <= cutoff) expiredIds.add(key.slice(5));
    }
  } catch (e) { console.warn('local retention index unavailable', e); }
  if (!expiredIds.size) return false;
  for (const id of expiredIds) await deleteLocalArtifacts(id);
  jobs = jobs.filter((j) => !expiredIds.has(j.id));
  saveJobs();
  return true;
}

function fmtRemaining(sec) {
  if (sec <= 0) return 'تمام شده';
  const d = Math.floor(sec / 86400), h = Math.floor((sec % 86400) / 3600), m = Math.floor((sec % 3600) / 60);
  if (d > 0) return `${fa(d)} روز${h ? ` و ${fa(h)} ساعت` : ''}`;
  if (h > 0) return `${fa(h)} ساعت${m ? ` و ${fa(m)} دقیقه` : ''}`;
  return `${fa(Math.max(1, m))} دقیقه`;
}

// ---------- views ----------
export function start(c) { ctx = c; enterApp(c.data).catch((e) => { console.error(e); toast('بارگذاری پنل کاربر ناموفق بود'); }); }
export function stop() {
  clearInterval(tickTimer); clearInterval(retentionTimer); clearTimeout(pollTimer);
  for (const u of previewUrls.values()) URL.revokeObjectURL(u);
  previewUrls.clear(); me = null;
}
async function enterApp(data) {
  me = data.user; offset = data.now * 1000 - Date.now();
  jobsKey = 'jobs:' + me.username; jobs = loadJobs();
  for (const j of jobs) if (j.built === undefined) j.built = false;
  await pruneExpiredLocalJobs();
  $('uname').textContent = me.username; $('avatar').textContent = me.username[0] || '?';
  setupUpload();
  renderStatus(); await render(); poll();
  clearInterval(tickTimer); tickTimer = setInterval(renderStatus, 20000);
  clearInterval(retentionTimer);
  retentionTimer = setInterval(async () => {
    if (await pruneExpiredLocalJobs()) await render();
  }, 60000);
  const support = document.querySelector('[data-support]');
  if (support) support.onclick = () => {
    let link = String(ctx?.data?.telegram_link || '').trim();
    const id = String(ctx?.data?.telegram_id || '').trim();
    if (!link && /^@?[A-Za-z0-9_]{4,32}$/.test(id)) link = 'https://t.me/' + id.replace(/^@/, '');
    let validTelegram = false;
    try { const parsed = new URL(link); validTelegram = parsed.protocol === 'https:' && ['t.me', 'telegram.me'].includes(parsed.hostname.toLowerCase()); } catch {}
    if (validTelegram) window.open(link, '_blank', 'noopener,noreferrer');
    else toast('راه ارتباطی تلگرام هنوز تنظیم نشده است');
  };
}

const BANNER = {
  expired: 'اشتراک شما تمام شده است. برای تمدید به تلگرام پیام بده.',
  exhausted: 'سهمیه‌ی پک شما تمام شده است. برای تمدید به تلگرام پیام بده.',
  disabled: 'حساب شما غیرفعال شده است. برای پیگیری به تلگرام پیام بده.',
};
const STATUS_LABEL = { active: 'فعال', expired: 'منقضی', exhausted: 'سهمیه تمام', disabled: 'غیرفعال' };
function curStatus() {
  if (!me) return 'disabled';
  if (me.status === 'active' && me.expires_at <= nowSec()) return 'expired';
  return me.status;
}
function renderStatus() {
  if (!me) return;
  const left = Math.max(0, me.expires_at - nowSec()), st = curStatus();
  $('stTime').textContent = fmtRemaining(left);
  const tp = me.duration_sec ? Math.min(100, (left / me.duration_sec) * 100) : 0;
  $('stTimeBar').firstElementChild.style.width = tp + '%';
  $('stTimeBar').className = 'bar' + (left <= 0 ? ' bad' : tp < 15 ? ' warn' : '');
  $('stPacks').textContent = `${fa(me.packs_used)} از ${fa(me.pack_limit)}`;
  const pp = me.pack_limit ? Math.min(100, (me.packs_used / me.pack_limit) * 100) : 100;
  $('stPackBar').firstElementChild.style.width = pp + '%';
  $('stPackBar').className = 'bar' + (pp >= 100 ? ' bad' : pp >= 80 ? ' warn' : '');
  const freeSlots = Math.max(0, me.pack_limit - me.packs_used - me.in_progress);
  $('stLeft').textContent = fa(freeSlots) + ' پک';
  $('stProg').textContent = me.in_progress > 0 ? `${fa(me.in_progress)} کار در حال انجام` : '';
  const b = $('stBadge'); b.textContent = STATUS_LABEL[st]; b.className = 'badge b-' + st;
  const banner = $('banner');
  banner.hidden = st === 'active';
  banner.classList.toggle('bad', st === 'disabled');
  if (st !== 'active') $('bannerTxt').textContent = BANNER[st];
  ctx.setTelegram($('bTg'), $('bTgId'));
  $('go').disabled = st !== 'active' || busyCreating || freeSlots <= 0;
}
async function refreshMe() {
  const r = await api('/api/me');
  if (r.ok) { me = r.j.user; offset = r.j.now * 1000 - Date.now(); renderStatus(); }
}

// ---------- jobs list ----------
const STATUS_FA = { queued: 'در صف', analyzing: 'هوش مصنوعی در حال تحلیل', plan_ready: 'تحلیل آماده', waiting_keys: 'منتظر کلید API سالم (خودکار تلاش می‌شود)', failed: 'ناموفق' };
const badge = (s, label) => `<span class="badge b-${s}">${esc(label || STATUS_FA[s] || s)}</span>`;

async function render() {
  const el = $('jobs');
  $('jobsCount').textContent = fa(jobs.length);
  for (const u of previewUrls.values()) URL.revokeObjectURL(u);
  previewUrls.clear();
  if (!jobs.length) { el.className = 'empty'; el.textContent = 'هنوز کاری نداری. اولین پکت را بساز ✨'; return; }
  el.className = '';
  const parts = [], results = new Map();
  for (const j of jobs) {
    const u = ui.get(j.id) || {};
    const res = await idb.get(j.id + ':result');
    results.set(j.id, res);
    if (res?.completed) j.built = true;
    const built = !!(j.built || res?.completed);
    const st = built ? 'done' : (u.building ? 'building' : j.status);
    const label = built ? 'ساخته شد' : (u.building ? (u.text || 'در حال ساخت…') : null);
    const created = Number(j.created_at || 0);
    const createdMs = created > 1e12 ? created : (created ? created * 1000 : Number(j.created || Date.now()));
    const canDownload = !!(res?.zip && built);
    const awaitingComplete = !!(res?.zip && !built);
    parts.push(`<div class="job" data-id="${j.id}">
      <div class="t"><b>${esc(j.name)}</b> ${badge(st, label)} <span class="mut">${new Date(createdMs).toLocaleString('fa-IR')}</span></div>
      ${j.error && !built ? `<div class="err">${esc(j.error)}</div>` : ''}
      ${j.notes ? `<div class="mut">${esc(j.notes)}</div>` : ''}
      ${res?.preview ? `<img data-prev="${j.id}" alt="پیش‌نمایش پک ساخته‌شده">` : ''}
      ${res?.previewError ? `<div class="mut preview-note">${esc(res.previewError)}</div>` : ''}
      ${res?.report ? `<details><summary>گزارش فایل‌ها</summary><table>${res.report.map((r) => `<tr><td dir="ltr">${esc(r.name)}</td><td>${r.skipped ? esc(r.skipped) : `${r.changed} تغییر · ${(r.size / 1024).toFixed(1)}KB ${r.errs?.length ? '<span class="err">' + esc(r.errs.join('; ')) + '</span>' : '✓'}`}</td></tr>`).join('')}</table></details>` : ''}
      <div class="acts">
        ${canDownload ? `<button data-a="dl" data-id="${j.id}">دانلود ZIP</button>` : ''}
        ${canDownload && res?.preview ? `<button class="sec" data-a="dlp" data-id="${j.id}">دانلود پیش‌نمایش</button>` : ''}
        ${awaitingComplete ? `<button data-a="complete" data-id="${j.id}">ثبت تکمیل و فعال‌سازی دانلود</button>` : ''}
        ${j.status === 'plan_ready' && !u.building && !awaitingComplete ? `<button class="sec" data-a="rebuild" data-id="${j.id}">${canDownload ? 'ساخت دوباره' : 'ساخت خروجی'}</button>` : ''}
        ${['failed', 'waiting_keys'].includes(j.status) ? `<button class="sec" data-a="retry" data-id="${j.id}">تلاش مجدد</button>` : ''}
        <button class="sec" data-a="del" data-id="${j.id}">حذف</button>
      </div>
    </div>`);
  }
  el.innerHTML = parts.join('');
  for (const img of el.querySelectorAll('img[data-prev]')) {
    const res = results.get(img.dataset.prev);
    if (res?.preview) {
      const url = URL.createObjectURL(res.preview);
      previewUrls.set(img.dataset.prev, url);
      img.src = url;
    }
  }
}

function download(blob, name) {
  if (!(blob instanceof Blob) || !blob.size) { toast('فایل خروجی در این مرورگر پیدا نشد؛ دوباره ساخت پک را اجرا کن'); return; }
  const url = URL.createObjectURL(blob), a = document.createElement('a');
  a.href = url; a.download = name; a.rel = 'noopener';
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}
const safeName = (n) => String(n || '').replace(/\.zip$/i, '').replace(/[^\w\-؀-ۿ]+/g, '_').slice(0, 40) || 'pack';

async function completeJob(j, result) {
  if (!result?.zip) { toast('فایل ZIP پیدا نشد'); return false; }
  let r;
  try { r = await api(`/api/jobs/${j.id}/complete`, { method: 'POST' }); }
  catch (e) {
    j.completePending = true;
    j.error = 'فایل ZIP ساخته شد، اما ارتباط با سرور برای ثبت نهایی برقرار نشد. دوباره تلاش کن.';
    await idb.set(j.id + ':result', result);
    saveJobs(); await render(); toast(j.error);
    return false;
  }
  if (!r.ok) {
    j.completePending = true;
    j.error = r.j?.error || 'ZIP ساخته شد، اما ثبت تکمیل در سرور انجام نشد. دوباره تلاش کن.';
    await idb.set(j.id + ':result', result);
    saveJobs(); await render(); toast(j.error);
    return false;
  }
  result.completed = true; result.completedAt = Date.now();
  delete result.previewError;
  await idb.set(j.id + ':result', result);
  j.built = true; j.completePending = false; j.error = '';
  saveJobs(); await refreshMe(); await render();
  toast('پک با موفقیت ساخته و ثبت شد ✓');
  return true;
}

$('jobs').addEventListener('click', async (e) => {
  const b = e.target.closest('button'); if (!b) return;
  const id = b.dataset.id, j = jobs.find((x) => x.id === id); if (!j) return;
  if (b.dataset.a === 'dl') { const r = await idb.get(id + ':result'); download(r?.zip, safeName(j.name) + '_new.zip'); }
  if (b.dataset.a === 'dlp') { const r = await idb.get(id + ':result'); download(r?.preview, safeName(j.name) + '_preview.png'); }
  if (b.dataset.a === 'complete') { const r = await idb.get(id + ':result'); await completeJob(j, r); }
  if (b.dataset.a === 'rebuild') buildJob(j, true);
  if (b.dataset.a === 'retry') {
    const r = await api(`/api/jobs/${id}/retry`, { method: 'POST' });
    if (!r.ok) { toast(r.j.error || 'خطا'); refreshMe(); return; }
    j.status = 'queued'; j.error = ''; saveJobs(); render(); poll(); refreshMe();
  }
  if (b.dataset.a === 'del') {
    if (!confirm('این کار حذف شود؟')) return;
    const dr = await api(`/api/jobs/${id}`, { method: 'DELETE' }).catch(() => null);
    if (dr && !dr.ok && dr.status !== 404) { toast(dr.j.error || 'حذف نشد'); return; }
    refreshMe();
    await deleteLocalArtifacts(id);
    jobs = jobs.filter((x) => x.id !== id); saveJobs(); render();
  }
});

// ---------- upload interactions ----------
function setupUpload() {
  const input = $('pack'), zone = $('uploadBox'), name = $('packName');
  if (!input || input.dataset.ready) return;
  input.dataset.ready = '1';

  const resetFile = (message) => {
    input.value = '';
    name.textContent = 'فقط فایل ZIP · حداکثر ۲۰ مگابایت';
    if (message) toast(message);
  };
  const acceptFile = (file) => {
    if (!file) { resetFile(); return false; }
    if (!/\.zip$/i.test(file.name)) {
      resetFile('فقط فایل ZIP قابل قبول است');
      return false;
    }
    if (file.size > 20_000_000) {
      resetFile('حجم فایل ZIP نباید بیشتر از ۲۰ مگابایت باشد');
      return false;
    }
    name.textContent = `${file.name} · ${(file.size / 1024 / 1024).toFixed(2)} MB`;
    toast('فایل ZIP با موفقیت آپلود شد ✓');
    return true;
  };

  input.addEventListener('change', () => {
    const file = input.files?.[0];
    if (!file) { resetFile(); return; }
    if (!acceptFile(file)) return;
  });

  if (zone) {
    for (const ev of ['dragenter', 'dragover']) zone.addEventListener(ev, (e) => { e.preventDefault(); zone.classList.add('dragover'); });
    for (const ev of ['dragleave', 'drop']) zone.addEventListener(ev, (e) => { e.preventDefault(); zone.classList.remove('dragover'); });
    zone.addEventListener('drop', (e) => {
      const file = [...(e.dataTransfer?.files || [])][0];
      if (!file) return;
      if (!/\.zip$/i.test(file.name)) { resetFile('فقط فایل ZIP قابل قبول است'); return; }
      if (file.size > 20_000_000) { resetFile('حجم فایل ZIP نباید بیشتر از ۲۰ مگابایت باشد'); return; }
      try {
        const dt = new DataTransfer();
        dt.items.add(file);
        input.files = dt.files;
        acceptFile(file);
      } catch {
        resetFile('انتقال فایل انجام نشد؛ از دکمه انتخاب فایل استفاده کن');
      }
    });
  }
}

// ---------- create job ----------
const val = (id) => $(id).value;
let busyCreating = false;
$('go').onclick = async () => {
  const f = $('pack').files[0];
  const settings = { brand: val('brand'), logoText: val('logoText'), soldText: val('soldText'), font: val('font'), remove: val('remove'), brandScale: +val('brandScale') || 100, logoScale: +val('logoScale') || 100, soldScale: +val('soldScale') || 100, italic: $('italic').checked, logoInvert: $('logoInvert').checked, dedupe: $('dedupe').checked, notes: val('notes') };
  const logoFile = $('logoFile').files[0] || null, fontFile = $('fontFile').files[0] || null;
  const msg = (t) => { $('msg').textContent = t; };
  if (curStatus() !== 'active') return msg(BANNER[curStatus()] || 'اجازه‌ی استفاده نداری');
  if (!f) return msg('اول فایل zip را انتخاب کن');
  if (!settings.brand && !settings.logoText && !logoFile && !settings.soldText) return msg('حداقل یکی از اسم، لوگو یا متن فروخته‌شد را پر کن');
  if (f.size > 20_000_000) return msg('حجم zip بیش از ۲۰ مگابایت است');
  busyCreating = true; $('go').disabled = true;
  try {
    msg('در حال خواندن پک…');
    const buf = await f.arrayBuffer();
    const entries = await readPack(buf);
    msg('در حال تحلیل ساختار…');
    const { cands, images, frameImages } = await analyse(entries);
    if (!cands.length) throw new Error('در این پک متن یا لوگوی قابل‌تشخیص پیدا نشد');
    msg('ارسال برای هوش مصنوعی…');
    const body = { request: { brand: settings.brand, logoText: settings.logoText, hasLogoImage: !!logoFile, soldText: settings.soldText, notes: settings.notes },
      summary: { frameImages, candidates: cands.map((c) => ({ sig: c.sig, files: c.files, shapes: c.shapes, w: c.w, h: c.h, fill: c.fill, img: c.img })) }, images };
    const r = await api('/api/jobs', { method: 'POST', body: JSON.stringify(body) });
    if (!r.ok) { if (r.status === 403) refreshMe(); throw new Error(r.j.error || 'خطای سرور'); }
    const jid = r.j.id;
    await idb.set(jid + ':pack', buf);
    if (logoFile) await idb.set(jid + ':logo', logoFile);
    if (fontFile) await idb.set(jid + ':font', fontFile);
    const createdAt = Number(r.j.created_at) || nowSec();
    await idb.set('meta:' + jid, { owner: me.username, created_at: createdAt });
    jobs.unshift({ id: jid, name: f.name, created: Date.now(), created_at: createdAt, status: 'queued', settings, built: false });
    saveJobs(); msg('ثبت شد. می‌توانی صفحه را ببندی ✓'); render(); poll(); refreshMe();
  } catch (e) { msg('خطا: ' + e.message); console.error(e); }
  busyCreating = false; renderStatus();
};

// ---------- poll + auto build ----------
async function poll() {
  clearTimeout(pollTimer);
  if (!me) return;
  if (await pruneExpiredLocalJobs()) await render();
  let pending = false, becameReady = false, quotaChanged = false;
  for (const j of jobs) {
    if (['plan_ready', 'failed'].includes(j.status)) continue;
    try {
      const r = await api('/api/jobs/' + j.id);
      if (r.status === 401) return;
      if (r.status === 404) { j.status = 'failed'; j.error = 'کار در سرور پیدا نشد (منقضی شده؟)'; continue; }
      const s = r.j;
      if (s.status === 'plan_ready' && j.status !== 'plan_ready') becameReady = true;
      if (s.status === 'failed' && j.status !== 'failed') quotaChanged = true;
      j.status = s.status; j.error = s.status === 'failed' || s.status === 'waiting_keys' ? s.error : ''; if (s.plan) { j.plan = s.plan; j.notes = s.plan.notes; }
    } catch { pending = true; continue; }
    if (!['plan_ready', 'failed'].includes(j.status)) pending = true;
  }
  saveJobs(); await render();
  if (becameReady || quotaChanged) refreshMe();
  for (const j of jobs) if (j.status === 'plan_ready' && !j.built && !ui.get(j.id)?.tried) { await buildJob(j, false); }
  if (pending) pollTimer = setTimeout(poll, 4000);
}

async function buildJob(j, force) {
  if (building) return;
  building = true;
  ui.set(j.id, { building: true, tried: true, text: 'در حال ساخت فایل نهایی…' });
  await render();
  try {
    let existing = await idb.get(j.id + ':result');
    if (existing?.zip && !existing.completed) {
      await completeJob(j, existing);
      return;
    }
    if (existing?.completed && !force) { j.built = true; return; }
    if (!j.plan) {
      const s = await api('/api/jobs/' + j.id);
      if (!s.ok) throw new Error(s.j?.error || 'دریافت طرح تحلیل ناموفق بود');
      j.plan = s.j.plan;
    }
    const buf = await idb.get(j.id + ':pack');
    if (!buf) throw new Error('فایل اصلی پک در این مرورگر پیدا نشد؛ با همان مرورگر و دستگاه برگرد');
    const entries = await readPack(buf);
    const logoFile = await idb.get(j.id + ':logo'), fontFile = await idb.get(j.id + ':font');
    const { blob, report, files, fixedTiles } = await build({
      entries, plan: j.plan, settings: j.settings, logoFile, fontFile,
      onProgress: (t) => { ui.set(j.id, { building: true, tried: true, text: t }); }
    });
    if (!(blob instanceof Blob) || !blob.size) throw new Error('فایل ZIP خروجی خالی ساخته شد');
    if (fixedTiles?.length) report.unshift({ name: 'اصلاح خودکار', skipped: 'جابه‌جایی تکه‌ها اصلاح شد: ' + fixedTiles.map((n) => n.split('/').pop()).join(', ') });

    // Save ZIP before optional preview rendering, so a preview error cannot destroy the result.
    const result = { zip: blob, preview: null, report, at: Date.now(), completed: false, previewError: '' };
    await idb.set(j.id + ':result', result);
    j.error = ''; saveJobs();

    try {
      const preview = await previewSheet(files);
      if (preview) result.preview = preview;
      else result.previewError = 'ساخت تصویر پیش‌نمایش در این مرورگر ممکن نشد؛ فایل ZIP همچنان قابل استفاده است.';
    } catch (previewErr) {
      result.previewError = 'ساخت پیش‌نمایش ناموفق بود: ' + String(previewErr?.message || previewErr).slice(0, 180);
      console.warn('preview generation failed; ZIP is preserved', previewErr);
    }
    await idb.set(j.id + ':result', result);
    await completeJob(j, result);
  } catch (e) {
    j.error = 'ساخت ناموفق: ' + (e?.message || e);
    console.error(e);
  } finally {
    ui.set(j.id, { building: false, tried: true });
    building = false; saveJobs();
    await render();
  }
}
