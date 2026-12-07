import { readPack, analyse, build, previewSheet, renderFrame } from './lib/pack.js';
import { initEmojiDownload } from './lib/emoji-download.js';
import { extractLottieColors, applyColorEditsToEntries, applyColorEditsToJson, hasColorEdits, normalizeHex, COLOR_PRESETS } from './lib/colors.js';

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fa = (n) => Number(n).toLocaleString('fa-IR');

// ---------- tiny IndexedDB key/value ----------
const idb = (() => {
  let p;
  const open = () => (p ||= new Promise((res, rej) => {
    let settled = false;
    const fail = (err) => { if (settled) return; settled = true; p = null; rej(err || new Error('IndexedDB unavailable')); };
    let r;
    try { r = indexedDB.open('emoji-rebrander', 1); }
    catch (e) { fail(e); return; }
    r.onupgradeneeded = () => {
      if (!r.result.objectStoreNames.contains('kv')) r.result.createObjectStore('kv');
    };
    r.onsuccess = () => {
      if (settled) { r.result.close(); return; }
      settled = true;
      r.result.onversionchange = () => { r.result.close(); p = null; };
      res(r.result);
    };
    r.onerror = () => fail(r.error);
    r.onblocked = () => fail(new Error('پایگاه ذخیره‌سازی مرورگر در تب دیگری قفل شده است؛ تب‌های دیگر سایت را ببند'));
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

// IndexedDB is the durable browser store; keep a volatile fallback so a storage quota error
// does not discard a ZIP that has already been generated in memory.
const volatileResults = new Map();
async function getLocalResult(id) {
  if (volatileResults.has(id)) return volatileResults.get(id);
  try {
    const saved = await idb.get(id + ':result');
    if (saved) return saved;
  } catch (e) { console.warn('IndexedDB result read failed; using in-memory result', e); }
  return null;
}

// ---------- shared helpers come from entry.js ----------
let ctx = null;
const api = (...a) => ctx.api(...a);
const toast = (t) => ctx.toast(t);

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function apiWithNotFoundRetry(path, opts, attempts = 3) {
  let response;
  for (let i = 0; i < attempts; i++) {
    response = await api(path, opts);
    if (response.status !== 404 || i === attempts - 1) return response;
    await wait(250 * (i + 1));
  }
  return response;
}

// ---------- state ----------
let me = null, offset = 0, localProcessingMode = false, telegramPackBot = ''; // offset = server time - local time (ms)
let committedColorEdits = {}; // per-file source color -> replacement color mapping
function updateLocalProcessingNotice() {
  const notice = $('localProcessingNotice');
  if (notice) notice.hidden = !localProcessingMode;
}
let jobs = [], jobsKey = 'jobs';
const ui = new Map();                // id -> {text, building, tried}
const previewUrls = new Map();
let building = false, tickTimer = null, pollTimer = null, retentionTimer = null, modeTimer = null;
const loadJobs = () => { try { const v = JSON.parse(localStorage.getItem(jobsKey) || '[]'); return Array.isArray(v) ? v.filter((j) => j && typeof j === 'object' && /^[a-f0-9]{32}$/.test(String(j.id || ''))).map((j) => ({ ...j, id: String(j.id), status: ['queued','analyzing','plan_ready','waiting_keys','failed'].includes(j.status) ? j.status : 'failed', name: String(j.name || 'پک بدون نام').slice(0, 240), created_at: Number(j.created_at) || 0, error: String(j.error || '').slice(0, 1000), notes: String(j.notes || '').slice(0, 1000) })) : []; } catch { return []; } };
const saveJobs = () => { try { localStorage.setItem(jobsKey, JSON.stringify(jobs)); } catch {} };
const nowSec = () => (Date.now() + offset) / 1000;
const DAY_SEC = 86400;
const MAX_ZIP = 50 * 1024 * 1024;
const MAX_ZIP_FA = '۵۰ مگابایت';
const MAX_ASSET_BYTES = 10 * 1024 * 1024;

async function deleteLocalArtifacts(id) {
  for (const k of ['pack', 'logo', 'font', 'result']) {
    try { await idb.del(`${id}:${k}`); } catch {}
  }
  try { await idb.del(`meta:${id}`); } catch {}
  volatileResults.delete(id);
  const oldUrl = previewUrls.get(id);
  if (oldUrl) { URL.revokeObjectURL(oldUrl); previewUrls.delete(id); }
}

// Reconcile the browser's staged job ID with the canonical ID returned by the Worker.
// Older deployments may generate their own ID; without this move the browser polls a
// different ID and gets a misleading "not found / 24 hours" error.
async function rekeyLocalJob(fromId, toId, job) {
  if (!fromId || !toId || fromId === toId) return;
  if (!/^[a-f0-9]{32}$/.test(String(toId))) throw new Error('شناسه کار برگشتی از سرور معتبر نیست');
  for (const suffix of [':pack', ':logo', ':font', ':result']) {
    const value = await idb.get(fromId + suffix);
    if (value !== undefined) {
      await idb.set(toId + suffix, value);
      await idb.del(fromId + suffix);
    }
  }
  const meta = await idb.get('meta:' + fromId);
  if (meta) {
    meta.created_at = Number(job?.created_at || meta.created_at || 0);
    meta.job = { ...(meta.job || {}), ...(job || {}), id: toId };
    await idb.set('meta:' + toId, meta);
    await idb.del('meta:' + fromId);
  }
  if (volatileResults.has(fromId)) {
    volatileResults.set(toId, volatileResults.get(fromId));
    volatileResults.delete(fromId);
  }
  const oldPreview = previewUrls.get(fromId);
  if (oldPreview) {
    URL.revokeObjectURL(oldPreview);
    previewUrls.delete(fromId);
  }
  if (ui.has(fromId)) { ui.set(toId, ui.get(fromId)); ui.delete(fromId); }
  if (seenJobs.has(fromId)) { seenJobs.delete(fromId); seenJobs.add(toId); }
  for (const item of jobs) if (item.id === fromId) item.id = toId;
  if (job) job.id = toId;
  saveJobs();
}

// Browser-only originals/results are removed after 24h too. Server/D1 cleanup is authoritative.
async function initUserJobStore() {
  const legacyKey = 'jobs:' + me.username;
  const scopedKey = 'jobs:' + me.id;
  // Migrate only entries whose IndexedDB ownership marker matches this exact account.
  // This prevents a deleted-and-recreated username from inheriting another account's history.
  try {
    if (!localStorage.getItem(scopedKey)) {
      let legacy = [];
      try { const parsed = JSON.parse(localStorage.getItem(legacyKey) || '[]'); if (Array.isArray(parsed)) legacy = parsed; } catch {}
      const safe = [];
      let storeReadable = true;
      for (const job of legacy) {
        const id = String(job?.id || '');
        if (!/^[a-f0-9]{32}$/.test(id)) continue;
        let meta;
        try { meta = await idb.get('meta:' + id); }
        catch { storeReadable = false; break; }
        if (meta?.owner_id === me.id) safe.push(job);
        else if (meta?.owner_id && meta.owner_id !== me.id) await deleteLocalArtifacts(id);
      }
      // If IndexedDB was unavailable, retain the legacy key for a later safe retry.
      if (storeReadable) {
        localStorage.setItem(scopedKey, JSON.stringify(safe));
        if (legacyKey !== scopedKey) localStorage.removeItem(legacyKey);
      }
    }
  } catch (e) { console.warn('user-scoped local history migration failed', e); }
  jobsKey = scopedKey;
  jobs = loadJobs();
}

async function restoreLocalJobsFromIdb() {
  const known = new Set(jobs.map((j) => j.id));
  try {
    for (const key of await idb.keys()) {
      if (typeof key !== 'string' || !key.startsWith('meta:')) continue;
      const meta = await idb.get(key);
      if (!meta || meta.owner_id !== me?.id || !meta.job?.id || known.has(meta.job.id)) continue;
      jobs.push(meta.job);
      known.add(meta.job.id);
    }
    saveJobs();
  } catch (e) { console.warn('could not restore local jobs list', e); }
}

async function pruneExpiredLocalJobs() {
  const cutoff = nowSec() - DAY_SEC;
  const expiredIds = new Set();
  for (const j of jobs) {
    const raw = Number(j.created_at || 0);
    const createdSec = raw > 1e12 ? raw / 1000 : (raw || Number(j.created || 0) / 1000);
    if (createdSec > 0 && createdSec <= cutoff) expiredIds.add(j.id);
    // Protect against a deleted account being recreated with the same username on this browser.
    try {
      const meta = await idb.get(`meta:${j.id}`);
      if (meta?.owner_id && me?.id && meta.owner_id !== me.id) expiredIds.add(j.id);
    } catch {}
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

const seenJobs = new Set();
const ICON_ZIP = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><path d="M14 3v5h5M10 12h2m-2 3h2m-2 3h2"/></svg>';
const ICON_OK = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="m5 12.5 4.5 4.5L19 7.5"/></svg>';
const ICON_WARN = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 8v5m0 3.5v.01M10.3 3.9 2.4 18a2 2 0 0 0 1.7 3h15.8a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z"/></svg>';
const ICON_DL = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 4v11m0 0-4-4m4 4 4-4M5 20h14"/></svg>';
const ICON_TRASH = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 7h16M10 11v6m4-6v6M6 7l1 12a2 2 0 0 0 2 2h6a2 2 0 0 0 2-2l1-12M9 7V4h6v3"/></svg>';
const retentionLabel = (createdMs) => {
  const left = Math.floor(createdMs / 1000 + DAY_SEC - nowSec());
  return left <= 0 ? 'در حال حذف خودکار…' : `حذف خودکار تا ${fmtRemaining(left)} دیگر`;
};
function refreshRetentionLabels() {
  document.querySelectorAll('.ret[data-created]').forEach((el) => { el.textContent = retentionLabel(Number(el.dataset.created)); });
}

function fmtRemaining(sec) {
  if (sec <= 0) return 'تمام شده';
  const d = Math.floor(sec / 86400), h = Math.floor((sec % 86400) / 3600), m = Math.floor((sec % 3600) / 60);
  if (d > 0) return `${fa(d)} روز${h ? ` و ${fa(h)} ساعت` : ''}`;
  if (h > 0) return `${fa(h)} ساعت${m ? ` و ${fa(m)} دقیقه` : ''}`;
  return `${fa(Math.max(1, m))} دقیقه`;
}

// ---------- views ----------
export function start(c) { ctx = c; initEmojiDownload({ api: c.api, toast: c.toast }); enterApp(c.data).catch((e) => { console.error(e); toast('بارگذاری پنل کاربر ناموفق بود'); }); }
export function stop() {
  clearInterval(tickTimer); clearInterval(retentionTimer); clearInterval(modeTimer); clearTimeout(pollTimer);
  for (const u of previewUrls.values()) URL.revokeObjectURL(u);
  previewUrls.clear(); seenJobs.clear(); me = null; localProcessingMode = false;
  closeColorModal(true); colorEntries = []; savedColors = []; committedColorEdits = {};
  updateColorEditBadge(); updateLocalProcessingNotice();
}
async function openTelegramPackDeepLink() {
  let target;
  try {
    const currentUrl = new URL(window.location.href);
    target = currentUrl.searchParams.get('tgpack');
    if (!/^[a-f0-9]{32}$/.test(String(target || ''))) return;
    currentUrl.searchParams.delete('tgpack');
    history.replaceState(null, '', currentUrl.pathname + currentUrl.search + currentUrl.hash);
  } catch { return; }
  try {
    const pack = await api(`/api/telegram-packs/${target}`);
    if (!pack.ok) throw new Error(pack.j?.error || 'پک برای جایگزینی پیدا نشد.');
    const pub = await api('/api/public');
    const localJob = jobs.find((j) => j.id === pack.j.source_job_id) || { id: pack.j.source_job_id, name: pack.j.pack_title || 'پک تلگرام' };
    telegramPackDialog(localJob, pub.ok ? (pub.j.telegram_pack_bot || '') : '', pack.j);
  } catch (e) { toast(e?.message || 'بازکردن صفحه جایگزینی ناموفق بود.'); }
}
async function enterApp(data) {
  me = data.user; offset = data.now * 1000 - Date.now();
  localProcessingMode = data.local_processing_mode === true;
  updateLocalProcessingNotice();
  await initUserJobStore();
  for (const j of jobs) if (j.built === undefined) j.built = false;
  await restoreLocalJobsFromIdb();
  await pruneExpiredLocalJobs();
  $('uname').textContent = me.username; $('avatar').textContent = me.username[0] || '?';
  setupUpload(); setupFilePickers(); setupColorEditor(); updateColorEditBadge();
  renderStatus(); await render(); poll();
  await openTelegramPackDeepLink();
  clearInterval(tickTimer); tickTimer = setInterval(renderStatus, 20000);
  clearInterval(modeTimer); modeTimer = setInterval(() => refreshMe().catch((e) => console.warn('mode refresh failed', e)), 60000);
  clearInterval(retentionTimer);
  retentionTimer = setInterval(async () => {
    if (await pruneExpiredLocalJobs()) await render(); else refreshRetentionLabels();
  }, 60000);
  const support = document.querySelector('[data-support]');
  if (support) support.onclick = () => {
    let link = String(ctx?.data?.telegram_link || '').trim();
    const id = String(ctx?.data?.telegram_id || '').trim();
    if (!link && /^@?[A-Za-z0-9_]{4,32}$/.test(id)) link = 'https://t.me/' + id.replace(/^@/, '');
    let validTelegram = false;
    try {
      const parsed = new URL(link);
      validTelegram = !parsed.username && !parsed.password &&
        (parsed.protocol === 'https:' && ['t.me', 'telegram.me'].includes(parsed.hostname.toLowerCase()) && parsed.pathname !== '/' ||
         parsed.protocol === 'tg:' && ['resolve', 'join'].includes(parsed.hostname.toLowerCase()) && [...parsed.searchParams.values()].some((v) => /^[A-Za-z0-9_+-]{4,128}$/.test(v)));
    } catch {}
    if (validTelegram) window.open(link, '_blank', 'noopener,noreferrer');
    else toast('راه ارتباطی تلگرام هنوز تنظیم نشده است');
  };
}

const BANNER = {
  expired: 'اشتراک شما تمام شده است. برای تمدید به تلگرام پیام بده.',
  exhausted: 'سهمیه‌ی پک شما تمام شده است. برای تمدید به تلگرام پیام بده.',
  disabled: 'حساب شما غیرفعال شده است. برای پیگیری به تلگرام پیام بده.',
};
const STATUS_LABEL = { active: 'اشتراک فعال', expired: 'منقضی', exhausted: 'سهمیه تمام', disabled: 'غیرفعال' };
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
  if (r.ok) { me = r.j.user; telegramPackBot = r.j.telegram_pack_bot || ''; offset = r.j.now * 1000 - Date.now(); localProcessingMode = r.j.local_processing_mode === true; updateLocalProcessingNotice(); renderStatus(); }
}

// ---------- jobs list ----------
const STATUS_FA = { queued: 'در صف', analyzing: 'هوش مصنوعی در حال تحلیل', plan_ready: 'تحلیل آماده', waiting_keys: 'منتظر کلید API سالم (خودکار تلاش می‌شود)', failed: 'ناموفق' };
const badge = (s, label) => `<span class="badge b-${s}">${esc(label || STATUS_FA[s] || s)}</span>`;

async function render() {
  const el = $('jobs');
  $('jobsCount').textContent = fa(jobs.length);
  for (const u of previewUrls.values()) URL.revokeObjectURL(u);
  previewUrls.clear();
  if (!jobs.length) { el.className = 'empty'; el.textContent = 'هنوز کاری نداری. فایل ZIP را آپلود کن و اولین پکت را بساز.'; return; }
  el.className = '';
  const parts = [], results = new Map();
  for (const j of jobs) {
    const u = ui.get(j.id) || {};
    const res = await getLocalResult(j.id);
    results.set(j.id, res);
    if (res?.completed) j.built = true;
    const built = !!(j.built || res?.completed);
    const st = built ? 'done' : (u.building ? 'building' : j.status);
    const label = built ? 'ساخته شد' : (u.building ? (u.text || 'در حال ساخت…') : null);
    const created = Number(j.created_at || 0);
    const createdMs = created > 1e12 ? created : (created ? created * 1000 : Number(j.created || Date.now()));
    const canDownload = !!(res?.zip && built);
    const awaitingComplete = !!(res?.zip && !built);
    const isBuilding = !!u.building;
    const spin = ['queued', 'analyzing', 'building'].includes(st);
    const ico = spin ? '<span class="job-spin" aria-hidden="true"></span>' : built ? ICON_OK : (j.status === 'failed' || j.status === 'waiting_keys') ? ICON_WARN : ICON_ZIP;
    const isNew = !seenJobs.has(j.id); seenJobs.add(j.id);
    parts.push(`<div class="job${isNew ? ' enter' : ''}${built ? ' is-done' : ''}" data-id="${j.id}" data-st="${st}">
      <div class="job-head">
        <span class="job-ico ji-${st}">${ico}</span>
        <div class="job-main"><b>${esc(j.name)}</b><span class="mut"><span>${new Date(createdMs).toLocaleString('fa-IR')}</span> · <span class="ret" data-created="${createdMs}">${retentionLabel(createdMs)}</span></span></div>
        ${badge(st, label)}
      </div>
      ${j.error && !built ? `<div class="err">${esc(j.error)}</div>` : ''}
      ${j.notes ? `<div class="mut job-notes">${esc(j.notes)}</div>` : ''}
      ${res?.preview ? `<div class="job-preview"><span class="mut">پیش‌نمایش پک ساخته‌شده</span><img data-prev="${j.id}" alt="پیش‌نمایش پک ساخته‌شده"></div>` : ''}
      ${res?.previewError ? `<div class="mut preview-note">${esc(res.previewError)}</div>` : ''}
      ${res?.storageWarning ? `<div class="mut preview-note">${esc(res.storageWarning)}</div>` : ''}
      ${res?.report ? `<details><summary>گزارش فایل‌ها</summary><table>${res.report.map((r) => `<tr><td dir="ltr">${esc(r.name)}</td><td>${r.skipped ? esc(r.skipped) : `${fa(Number(r.changed) || 0)} تغییر · ${((Number(r.size) || 0) / 1024).toFixed(1)}KB ${r.errs?.length ? '<span class="err">' + esc(r.errs.join('; ')) + '</span>' : '✓'}`}</td></tr>`).join('')}</table></details>` : ''}
      <div class="acts">
        ${canDownload ? `<button class="act-dl" data-a="dl" data-id="${j.id}">${ICON_DL}<span>دانلود پک</span></button><button class="sec tg-pack-action" data-a="tg-pack" data-id="${j.id}">✈ پک کن</button>` : ''}
        ${canDownload && res?.preview ? `<button class="sec" data-a="dlp" data-id="${j.id}">دانلود پیش‌نمایش</button>` : ''}
        ${awaitingComplete ? `<button data-a="complete" data-id="${j.id}">ثبت تکمیل و فعال‌سازی دانلود</button>` : ''}
        ${j.status === 'plan_ready' && j.error && !res?.zip ? `<button class="sec" data-a="retry-build" data-id="${j.id}">تلاش مجدد ساخت</button>` : ''}
        ${['failed', 'waiting_keys'].includes(j.status) ? `<button class="sec" data-a="retry" data-id="${j.id}">تلاش مجدد تحلیل</button>` : ''}
        ${isBuilding ? '<button class="sec" disabled>در حال ساخت…</button>' : `<button class="sec act-del" data-a="del" data-id="${j.id}">${ICON_TRASH}<span>حذف</span></button>`}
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
  if (!(blob instanceof Blob) || !blob.size) { toast('فایل خروجی در این مرورگر پیدا نشد؛ با فایل اصلی یک کار جدید بساز'); return; }
  const url = URL.createObjectURL(blob), a = document.createElement('a');
  a.href = url; a.download = name; a.rel = 'noopener';
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}
const safeName = (n) => String(n || '').replace(/\.zip$/i, '').replace(/[^\w\-؀-ۿ]+/g, '_').slice(0, 40) || 'pack';


function closeTelegramPackDialog() {
  const d = document.getElementById('tgPackDialog');
  if (d) { try { d.close(); } catch {} d.remove(); }
}
async function showTelegramPackResult(d, job, botName, packId, initialState = null) {
  const form = d.querySelector('form');
  form.innerHTML = `<button type="button" class="tg-pack-close" id="tgPackX" aria-label="بستن">×</button>
    <div class="tg-pack-kicker">TELEGRAM PACK BUILDER</div><h2>وضعیت پک تلگرام</h2>
    <div id="tgPackResult" class="tg-pack-result" aria-live="polite"></div>
    <div class="tg-pack-actions"><button type="button" class="sec" id="tgPackRefresh">به‌روزرسانی وضعیت</button><button type="button" class="main" id="tgPackNew">ساخت پک جدید</button></div>`;
  form.querySelector('#tgPackX').onclick = closeTelegramPackDialog;
  form.querySelector('#tgPackNew').onclick = () => { closeTelegramPackDialog(); telegramPackDialog(job, botName); };
  const result = form.querySelector('#tgPackResult');
  let current = initialState || null;
  const renderState = (state) => {
    current = state;
    const files = Array.isArray(state.files) ? state.files : [];
    const skipped = files.filter((f) => f.status === 'skipped');
    const working = ['queued', 'processing', 'finalizing'].includes(state.status);
    const statusText = state.status === 'needs_replacement'
      ? 'هنوز پک ساخته نشده؛ فایل‌های ردشده را جایگزین کن.'
      : state.status === 'finalizing'
        ? 'در حال حذف فایل‌های خراب و نهایی‌سازی پک…'
        : state.status === 'finalized'
          ? 'پک نهایی شد؛ فایل‌های خراب حذف شدند و دیگر امکان جایگزینی وجود ندارد.'
          : state.status === 'done'
            ? (skipped.length ? `پک ساخته شد؛ ${fa(state.done || 0)} فایل موفق و ${fa(skipped.length)} فایل ردشده.` : 'همه فایل‌ها با موفقیت در پک قرار گرفتند.')
            : working ? (state.progress || 'ساخت پک در پس‌زمینه ادامه دارد…')
              : state.status === 'failed' ? (state.error || 'ساخت پک با خطا متوقف شد.')
                : (state.progress || 'وضعیت پک آماده بررسی است.');
    const linkHtml = state.link
      ? `<p>لینک پک:</p><a class="tg-pack-link" dir="ltr" href="${esc(state.link)}" target="_blank" rel="noopener noreferrer">${esc(state.link)}</a>`
      : '';
    const canReplace = ['done', 'needs_replacement'].includes(state.status);
    const skippedHtml = skipped.length && canReplace ? `<section class="tg-replace-list">
      <b>فایل‌های ردشده؛ برای هرکدام فایل TGS سالم انتخاب و ارسال کن:</b>
      ${skipped.map((f) => `<div class="tg-replace-row">
        <div class="tg-replace-meta"><b dir="auto">${esc(f.name || `فایل ${Number(f.idx) + 1}`)}</b><small>${esc(f.error || 'تلگرام این فایل را نپذیرفت.')}</small></div>
        <input type="file" accept=".tgs,application/gzip" data-replace-idx="${Number(f.idx)}" hidden>
        <div class="tg-replace-controls">
          <button type="button" class="sec" data-pick-replace="${Number(f.idx)}" ${working ? 'disabled' : ''}>انتخاب فایل</button>
          <small class="tg-replace-selected" data-replace-selected="${Number(f.idx)}">فایلی انتخاب نشده</small>
          <button type="button" class="main" data-upload-replace="${Number(f.idx)}" disabled>ارسال جایگزین</button>
        </div>
      </div>`).join('')}
    </section>` : '';
    const replaceHint = skipped.length && state.status === 'done'
      ? '<p class="mut">برای جایگزینی از دکمه‌های بالا استفاده کن. اگر نمی‌خواهی فایل‌ها را جایگزین کنی، دکمه «تکمیل پک بدون جایگزینی» را زیر پیام ربات در تلگرام بزن.</p>'
      : '';
    result.innerHTML = `<div class="tg-pack-progress">${esc(statusText)}</div>${linkHtml}
      ${working ? '<p class="mut">می‌توانی پنجره را ببندی؛ پردازش در سرور ادامه دارد. برای دیدن نتیجه دوباره «پک تلگرام» را باز کن.</p>' : ''}
      ${replaceHint}${skippedHtml}
      ${state.status === 'failed' ? `<p class="err">${esc(state.error || 'خطای نامشخص')}</p>` : ''}`;
  };
  const loadState = async () => {
    const r = await api(`/api/telegram-packs/${packId}`);
    if (!r.ok) throw new Error(r.j?.error || 'دریافت وضعیت پک ناموفق بود.');
    renderState(r.j);
    return r.j;
  };
  renderState(current || { status: 'queued', progress: 'در حال دریافت وضعیت پک…', files: [] });
  form.querySelector('#tgPackRefresh').onclick = async () => {
    const b = form.querySelector('#tgPackRefresh'); b.disabled = true;
    try { await loadState(); } catch (e) { toast(e.message); }
    finally { b.disabled = false; }
  };
  result.addEventListener('click', async (event) => {
    const pick = event.target.closest('button[data-pick-replace]');
    if (pick) {
      const idx = Number(pick.dataset.pickReplace);
      const input = result.querySelector(`input[data-replace-idx="${idx}"]`);
      if (input && !pick.disabled) input.click();
      return;
    }
    const uploadButton = event.target.closest('button[data-upload-replace]');
    if (!uploadButton) return;
    const idx = Number(uploadButton.dataset.uploadReplace);
    const input = result.querySelector(`input[data-replace-idx="${idx}"]`);
    const file = input?.files?.[0];
    const row = uploadButton.closest('.tg-replace-row');
    const showError = (message) => {
      let note = row?.querySelector('.tg-replace-error');
      if (!note && row) { note = document.createElement('small'); note.className = 'tg-replace-error'; row.appendChild(note); }
      if (note) note.textContent = message;
    };
    if (!input || !file) { toast('ابتدا فایل جایگزین را انتخاب کن.'); return; }
    const pickButton = row.querySelector('[data-pick-replace]');
    uploadButton.disabled = true;
    if (pickButton) pickButton.disabled = true;
    input.disabled = true;
    try {
      if (!/\.tgs$/i.test(file.name)) throw new Error('فایل جایگزین باید پسوند TGS داشته باشد.');
      let bytes = new Uint8Array(await file.arrayBuffer());
      if (bytes.byteLength < 2 || bytes.byteLength > 65536) throw new Error('حجم فایل باید حداکثر ۶۴ کیلوبایت باشد.');
      if (globalThis.pako) {
        let lot;
        try { lot = JSON.parse(globalThis.pako.ungzip(bytes, { to: 'string' })); }
        catch { throw new Error('فایل TGS خراب است یا ساختار JSON آن معتبر نیست.'); }
        if (!lot || lot.w !== 512 || lot.h !== 512) throw new Error('ابعاد فایل TGS باید ۵۱۲×۵۱۲ باشد.');
        if (lot.tgs !== 1) bytes = globalThis.pako.gzip(JSON.stringify({ ...lot, tgs: 1 }), { level: 9 });
        if (bytes.byteLength > 65536) throw new Error('فایل پس از اصلاح بیشتر از ۶۴ کیلوبایت شد.');
      } else if (bytes[0] !== 0x1f || bytes[1] !== 0x8b) throw new Error('فایل TGS باید GZIP معتبر باشد.');
      showError('در حال ارسال فایل جایگزین…');
      const upload = await api(`/api/telegram-packs/${packId}/replace?idx=${idx}&name=${encodeURIComponent(file.name)}`, {
        method: 'POST', body: bytes, headers: { 'content-type': 'application/octet-stream' }
      });
      if (!upload.ok) throw new Error(upload.j?.error || 'ارسال فایل جایگزین انجام نشد.');
      showError('فایل دریافت شد؛ در صف ارسال به تلگرام قرار گرفت.');
      let state = null;
      for (let n = 0; n < 120; n++) {
        await wait(2000);
        state = await loadState();
        if (['done', 'needs_replacement', 'failed', 'finalized'].includes(state.status)) break;
      }
      if (state && ['done', 'needs_replacement', 'failed', 'finalized'].includes(state.status)) {
        toast(state.status === 'done'
          ? (state.skipped_count ? 'جایگزینی پردازش شد؛ فایل‌های ردشده باقی‌مانده هم قابل جایگزینی هستند.' : 'جایگزینی با موفقیت انجام شد.')
          : state.status === 'needs_replacement' ? 'این فایل هنوز نیاز به جایگزینی دارد.'
            : state.status === 'finalized' ? 'این پک نهایی شده و دیگر قابل جایگزینی نیست.'
              : 'پردازش پک با خطا متوقف شد.');
      } else showError('پردازش در پس‌زمینه ادامه دارد؛ بعداً وضعیت را به‌روزرسانی کن.');
    } catch (error) {
      if (input.isConnected) {
        input.disabled = false;
        uploadButton.disabled = false;
        if (pickButton) pickButton.disabled = false;
      }
      showError(error?.message || 'جایگزینی فایل ناموفق بود.');
    }
  });
  result.addEventListener('change', (event) => {
    const input = event.target.closest('input[data-replace-idx]');
    if (!input) return;
    const idx = Number(input.dataset.replaceIdx);
    const selected = result.querySelector(`[data-replace-selected="${idx}"]`);
    const upload = result.querySelector(`[data-upload-replace="${idx}"]`);
    const file = input.files?.[0];
    if (selected) selected.textContent = file ? file.name : 'فایلی انتخاب نشده';
    if (upload) upload.disabled = !file || ['queued', 'processing', 'finalizing', 'finalized'].includes(current?.status);
  });
}
async function telegramPackDialog(job, botName, existingPack = null) {
  closeTelegramPackDialog();
  const botLink = botName ? `https://t.me/${encodeURIComponent(botName)}?start=pack` : '';
  const d = document.createElement('dialog');
  d.id = 'tgPackDialog';
  d.className = 'tg-pack-dialog';
  d.innerHTML = `<form method="dialog" class="tg-pack-panel">
    <button type="button" class="tg-pack-close" id="tgPackX" aria-label="بستن">×</button>
    <div class="tg-pack-kicker">TELEGRAM PACK BUILDER</div>
    <h2>ساخت پک در تلگرام</h2>
    <div class="tg-pack-warn" role="alert"><b>حتماً ربات را Start بزنید!</b> اگر Start نزنید، پک ساخته نمی‌شود. لینک نهایی پک هم همین‌جا نمایش داده می‌شود و ربات آن را در تلگرام برایتان می‌فرستد.</div>
    <p class="mut">۱) ابتدا ربات پک‌ساز را باز کن و حتماً روی Start بزن؛ بدون Start امکان ساخت پک وجود ندارد.</p>
    <a class="tg-pack-link" href="${botLink}" target="_blank" rel="noopener noreferrer">۱. باز کردن ربات پک‌ساز @${esc(botName || '')} و زدن Start ↗</a>
    <p class="mut">۲) سپس برای پیدا کردن شناسه عددی حساب تلگرامت، ربات @myidbot را باز کن و دستور /start را بفرست.</p>
    <a class="tg-pack-link secondary" href="https://t.me/myidbot" target="_blank" rel="noopener noreferrer">۲. باز کردن @myidbot برای دریافت آیدی عددی ↗</a>
    <label for="tgPackUid">آیدی عددی تلگرام</label>
    <input id="tgPackUid" inputmode="numeric" autocomplete="off" placeholder="مثلاً 123456789" maxlength="15" required>
    <label for="tgPackTitle">عنوان پک</label>
    <input id="tgPackTitle" maxlength="64" value="${esc(String(job.name || '').replace(/\.zip$/i, '').replace(/\s*\(\d+\)$/, ''))}" placeholder="عنوان نمایشی پک" required>
    <label for="tgPackName">لینک یا نام پک</label>
    <input id="tgPackName" dir="ltr" maxlength="180" placeholder="https://t.me/addemoji/MyPack" required>
    <p class="mut">توکن ربات را مدیر ثبت می‌کند و کاربران آن را نمی‌بینند. فقط آیدی عددی، عنوان و لینک پک را وارد کن. اگر تلگرام یک فایل را نپذیرد، همان فایل رد می‌شود و بقیه ادامه می‌یابند؛ بعداً می‌توانی فایل ردشده را جایگزین کنی.</p>
    <div id="tgPackNotice" class="tg-pack-warn" role="status" aria-live="polite" hidden></div>
    <div id="tgPackProgress" class="tg-pack-progress" role="status" aria-live="polite"></div>
    <div class="tg-pack-actions">
      <button type="button" class="sec" id="tgPackCancel">انصراف</button>
      <button type="button" class="main" id="tgPackStart">شروع ساخت پک</button>
    </div>
  </form>`;
  document.body.appendChild(d);
  d.showModal();
  d.querySelector('#tgPackCancel').onclick = closeTelegramPackDialog;
  d.querySelector('#tgPackX').onclick = closeTelegramPackDialog;
  d.addEventListener('cancel', (e) => { e.preventDefault(); closeTelegramPackDialog(); });
  d.querySelector('form').addEventListener('submit', e => { e.preventDefault(); });
  if (existingPack) {
    await showTelegramPackResult(d, job, botName, existingPack.id, existingPack);
    return;
  }
  d.querySelector('#tgPackStart').onclick = async () => {
    const btn = d.querySelector('#tgPackStart');
    const progress = d.querySelector('#tgPackProgress');
    const telegram_uid = d.querySelector('#tgPackUid').value.trim().replace(/[۰-۹]/g, c => String(c.charCodeAt(0)-0x06f0)).replace(/[٠-٩]/g, c => String(c.charCodeAt(0)-0x0660));
    const title = d.querySelector('#tgPackTitle').value.trim();
    const pack_link = d.querySelector('#tgPackName').value.trim();
    if (!/^\d{5,15}$/.test(telegram_uid)) { progress.textContent = 'آیدی عددی معتبر نیست؛ آن را از @myidbot کپی کن.'; return; }
    if (!title || title.length > 64 || !pack_link) { progress.textContent = 'عنوان و لینک پک را کامل وارد کن.'; return; }
    btn.disabled = true; d.querySelector('#tgPackCancel').disabled = true;
    const notice = d.querySelector('#tgPackNotice');
    const stayMsg = '<b>در سایت بمان!</b> تا پایان آپلود فایل‌ها صفحه را نبند و از سایت خارج نشو.';
    const leaveMsg = '<b>✓ می‌توانی از سایت بیرون بروی.</b> فایل‌ها کامل دریافت شد؛ ساخت پک در پس‌زمینه ادامه دارد و لینک نهایی در تلگرام برایت ارسال می‌شود.';
    const guard = (e) => { e.preventDefault(); e.returnValue = ''; };
    const closeBtnOk = () => { const c = d.querySelector('#tgPackCancel'); c.disabled = false; c.textContent = 'بستن پنجره'; };
    window.addEventListener('beforeunload', guard);
    notice.innerHTML = stayMsg; notice.hidden = false;
    progress.textContent = 'در حال خواندن فایل‌های پک خروجی…';
    try {
      const result = await getLocalResult(job.id);
      if (!result?.zip) throw new Error('فایل ZIP خروجی در این مرورگر پیدا نشد.');
      if (!globalThis.JSZip) throw new Error('کتابخانه ZIP بارگذاری نشده است؛ صفحه را تازه‌سازی کن.');
      const zip = await JSZip.loadAsync(await result.zip.arrayBuffer());
      const entries = Object.values(zip.files).filter(f => !f.dir && /\.tgs$/i.test(f.name)).sort((x,y) => x.name.localeCompare(y.name, undefined, {numeric:true}));
      if (!entries.length) throw new Error('در ZIP خروجی فایل TGS پیدا نشد.');
      if (entries.length > 200) throw new Error('تلگرام حداکثر ۲۰۰ فایل در هر پک می‌پذیرد.');
      const pack = await api('/api/telegram-packs', { method:'POST', body: JSON.stringify({ source_job_id: job.id, telegram_uid, title, pack_link }) });
      if (!pack.ok) throw new Error(pack.j?.error || 'ساخت درخواست پک ناموفق بود.');
      const packId = pack.j.id;
      progress.textContent = `در حال آپلود فایل‌ها به سرور: ۰ از ${fa(entries.length)}`;
      let locallySkipped = 0;
      for (let i=0; i<entries.length; i++) {
        let bytes = await entries[i].async('uint8array');
        const shortName = entries[i].name.split('/').pop();
        let skipReason = '';
        if (globalThis.pako) {
          let lot;
          try { lot = JSON.parse(globalThis.pako.ungzip(bytes, { to: 'string' })); }
          catch { skipReason = 'ساختار GZIP یا JSON فایل TGS خراب است.'; }
          if (!skipReason && (!lot || lot.w !== 512 || lot.h !== 512)) {
            skipReason = `ابعاد فایل معتبر نیست (${lot?.w || '?'}×${lot?.h || '?'}؛ باید ۵۱۲×۵۱۲ باشد).`;
          }
          if (!skipReason && lot.tgs !== 1) { lot.tgs = 1; bytes = globalThis.pako.gzip(JSON.stringify(lot), { level: 9 }); }
        } else if (bytes[0] !== 0x1f || bytes[1] !== 0x8b) {
          skipReason = 'فایل TGS از نوع GZIP نیست.';
        }
        if (!skipReason && (bytes.byteLength < 2 || bytes.byteLength > 65536)) {
          skipReason = 'حجم فایل پس از آماده‌سازی بیشتر از ۶۴ کیلوبایت است.';
        }
        const name = shortName || `emoji_${i + 1}.tgs`;
        if (skipReason) {
          const skipped = await api(`/api/telegram-packs/${packId}/files?idx=${i}&name=${encodeURIComponent(name)}&skip=1`, {
            method: 'POST', body: JSON.stringify({ reason: skipReason })
          });
          if (!skipped.ok) throw new Error(skipped.j?.error || `ثبت فایل ردشده ${i+1} ناموفق بود.`);
          locallySkipped++;
        } else {
          const uploaded = await api(`/api/telegram-packs/${packId}/files?idx=${i}&name=${encodeURIComponent(name)}`, { method:'POST', body: bytes, headers:{'content-type':'application/octet-stream'} });
          if (!uploaded.ok) throw new Error(uploaded.j?.error || `آپلود فایل ${i+1} ناموفق بود.`);
        }
        progress.textContent = `در حال آماده‌سازی فایل‌ها: ${fa(i+1)} از ${fa(entries.length)}${locallySkipped ? ` · ${fa(locallySkipped)} فایل رد شد` : ''}`;
      }
      const started = await api(`/api/telegram-packs/${packId}/start`, { method:'POST', body: JSON.stringify({}) });
      if (!started.ok) throw new Error(started.j?.error || 'شروع پردازش ناموفق بود.');
      window.removeEventListener('beforeunload', guard);
      notice.innerHTML = leaveMsg;
      closeBtnOk();
      progress.textContent = 'فایل‌ها دریافت شدند؛ در حال ساخت پک در تلگرام…';
      let finalState = null;
      for (let n=0; n<900; n++) {
        await wait(2000);
        const state = await api(`/api/telegram-packs/${packId}`);
        if (!state.ok) throw new Error(state.j?.error || 'دریافت وضعیت پردازش ناموفق بود.');
        finalState = state.j;
        progress.textContent = `${finalState.progress || 'در حال پردازش…'} · ${fa(finalState.done || 0)} از ${fa(finalState.total || entries.length)}`;
        if (['done', 'needs_replacement', 'finalized'].includes(finalState.status)) break;
        if (finalState.status === 'failed') throw new Error(finalState.error || 'ساخت پک ناموفق شد.');
      }
      if (!finalState || !['done', 'needs_replacement', 'finalized'].includes(finalState.status)) {
        progress.textContent = `${finalState?.progress || 'ساخت پک ادامه دارد…'} — پردازش در سرور ادامه دارد.`;
        notice.innerHTML = '<b>✓ می‌توانی از سایت بیرون بروی.</b> ساخت پک در پس‌زمینه ادامه دارد؛ ربات پس از پایان نتیجه را در تلگرام می‌فرستد.';
        await showTelegramPackResult(d, job, botName, packId, finalState || { status: 'queued', progress: 'پردازش در پس‌زمینه ادامه دارد.', files: [] });
        return;
      }
      window.removeEventListener('beforeunload', guard);
      closeBtnOk();
      await showTelegramPackResult(d, job, botName, packId, finalState);
      if (finalState.status === 'done' || finalState.status === 'finalized') {
        toast(finalState.skipped_count ? `پک ساخته شد؛ ${fa(finalState.skipped_count)} فایل قابل جایگزینی است.` : 'پک تلگرام با موفقیت ساخته شد ✓');
      } else {
        toast('فایل‌ها رد شدند؛ از همین پنجره آن‌ها را جایگزین کن.');
      }
    } catch (err) {
      window.removeEventListener('beforeunload', guard);
      notice.hidden = true;
      progress.textContent = err?.message || 'خطای ناشناخته';
      btn.disabled = false; d.querySelector('#tgPackCancel').disabled = false;
    }
  };
}

async function completeJob(j, result) {
  if (!result?.zip) { toast('فایل ZIP پیدا نشد'); return false; }
  let r;
  try { r = await apiWithNotFoundRetry(`/api/jobs/${j.id}/complete`, { method: 'POST' }, 3); }
  catch (e) {
    j.completePending = true;
    j.error = 'فایل ZIP ساخته شد، اما ارتباط با سرور برای ثبت نهایی برقرار نشد. دوباره تلاش کن.';
    try { await idb.set(j.id + ':result', result); volatileResults.delete(j.id); }
    catch (storageErr) { volatileResults.set(j.id, result); console.warn('could not persist pending completion', storageErr); }
    saveJobs(); await render(); toast(j.error);
    return false;
  }
  if (!r.ok) {
    j.completePending = true;
    j.error = r.j?.error || 'ZIP ساخته شد، اما ثبت تکمیل در سرور انجام نشد. دوباره تلاش کن.';
    try { await idb.set(j.id + ':result', result); volatileResults.delete(j.id); }
    catch (storageErr) { volatileResults.set(j.id, result); console.warn('could not persist pending completion', storageErr); }
    saveJobs(); await render(); toast(j.error);
    return false;
  }
  result.completed = true; result.completedAt = Date.now();
  delete result.previewError;
  try { await idb.set(j.id + ':result', result); volatileResults.delete(j.id); }
  catch (storageErr) { volatileResults.set(j.id, result); console.warn('completion flag could not be persisted; server already counted this pack', storageErr); toast('پک ساخته شد؛ لطفاً ZIP را پیش از بستن صفحه دانلود کن.'); }
  j.built = true; j.completePending = false; j.error = '';
  saveJobs(); await refreshMe(); await render();
  toast('پک با موفقیت ساخته و ثبت شد ✓');
  return true;
}

$('jobs').addEventListener('click', async (e) => {
  const b = e.target.closest('button'); if (!b) return;
  const id = b.dataset.id, j = jobs.find((x) => x.id === id); if (!j) return;
  if (b.dataset.a === 'dl') { const r = await getLocalResult(id); download(r?.zip, safeName(j.name) + '_new.zip'); }
  if (b.dataset.a === 'tg-pack') {
    if (!telegramPackBot) {
      const pubInfo = await api('/api/public');
      telegramPackBot = pubInfo.ok ? (pubInfo.j.telegram_pack_bot || '') : '';
    }
    if (!telegramPackBot) { toast('مدیر هنوز ربات ساخت پک تلگرام را تنظیم نکرده است.'); return; }
    try {
      const previous = await api(`/api/telegram-packs?source_job_id=${encodeURIComponent(j.id)}`);
      if (previous.ok && (
        Number(previous.j.skipped_count || 0) > 0 ||
        ['queued', 'processing', 'needs_replacement', 'finalized'].includes(previous.j.status)
      )) {
        telegramPackDialog(j, telegramPackBot, previous.j);
        return;
      }
    } catch (error) { console.warn('previous Telegram pack lookup failed', error); }
    telegramPackDialog(j, telegramPackBot);
  }
  if (b.dataset.a === 'dlp') { const r = await getLocalResult(id); download(r?.preview, safeName(j.name) + '_preview.png'); }
  if (b.dataset.a === 'complete') {
    try { const r = await getLocalResult(id); await completeJob(j, r); }
    catch (err) { console.error(err); toast('ثبت تکمیل انجام نشد؛ اتصال و فضای ذخیره‌سازی مرورگر را بررسی کن'); }
  }
  if (b.dataset.a === 'retry-build') {
    ui.delete(id); j.error = ''; saveJobs(); await render();
    await buildJob(j);
  }
  if (b.dataset.a === 'retry') {
    let r;
    try { r = await api(`/api/jobs/${id}/retry`, { method: 'POST' }); }
    catch { toast('ارتباط با سرور برقرار نشد؛ تلاش مجدد انجام نشد'); return; }
    if (!r.ok) { toast(r.j.error || 'خطا'); refreshMe(); return; }
    j.status = 'queued'; j.error = ''; saveJobs(); render(); poll(); refreshMe();
  }
  if (b.dataset.a === 'del') {
    if (ui.get(id)?.building) { toast('تا پایان ساخت پک امکان حذف وجود ندارد'); return; }
    if (!confirm('این کار حذف شود؟')) return;
    let dr;
    try { dr = await api(`/api/jobs/${id}`, { method: 'DELETE' }); }
    catch { toast('ارتباط با سرور برقرار نشد؛ کار حذف نشد'); return; }
    if (!dr.ok && dr.status !== 404) { toast(dr.j.error || 'حذف نشد'); return; }
    refreshMe();
    await deleteLocalArtifacts(id);
    if (j.storage_id && j.storage_id !== id) await deleteLocalArtifacts(j.storage_id);
    const card = document.querySelector(`.job[data-id="${id}"]`);
    if (card) { card.classList.add('leaving'); await new Promise((r) => setTimeout(r, 280)); }
    seenJobs.delete(id);
    jobs = jobs.filter((x) => x.id !== id); saveJobs(); render();
  }
});

// ---------- small file pickers (logo / font) ----------
function setupFilePickers() {
  for (const [inputId, nameId] of [['logoFile', 'logoFileName'], ['fontFile', 'fontFileName']]) {
    const input = $(inputId), label = $(nameId);
    if (!input || !label || input.dataset.ready) continue;
    input.dataset.ready = '1';
    input.addEventListener('change', () => {
      const f = input.files?.[0];
      if (!f) { label.textContent = 'فایلی انتخاب نشده'; label.classList.remove('has-file'); return; }
      const isFont = inputId === 'fontFile';
      const ext = (f.name.split('.').pop() || '').toLowerCase();
      const allowed = isFont ? ['ttf', 'otf', 'woff', 'woff2'].includes(ext)
        : (['png', 'jpg', 'jpeg', 'webp'].includes(ext) && (!f.type || ['image/png', 'image/jpeg', 'image/webp'].includes(f.type)));
      if (!allowed) {
        input.value = ''; label.textContent = 'فایلی انتخاب نشده'; label.classList.remove('has-file');
        toast(isFont ? 'فرمت فونت باید TTF، OTF، WOFF یا WOFF2 باشد' : 'فرمت لوگو باید PNG، JPG یا WebP باشد');
        return;
      }
      if (f.size > MAX_ASSET_BYTES) {
        input.value = ''; label.textContent = 'فایلی انتخاب نشده'; label.classList.remove('has-file');
        toast('حجم فایل لوگو یا فونت نباید بیشتر از ۱۰ مگابایت باشد');
        return;
      }
      label.textContent = f.name; label.classList.add('has-file');
      if (isFont && $('font')) $('font').value = 'custom';
    });
  }
}

// ---------- upload interactions ----------
function setupUpload() {
  const input = $('pack'), zone = $('uploadBox'), name = $('packName');
  if (!input || input.dataset.ready) return;
  input.dataset.ready = '1';

  const resetFile = (message) => {
    input.value = '';
    committedColorEdits = {};
    updateColorEditBadge();
    const colorBtn = $('openColorEditor'); if (colorBtn) colorBtn.disabled = true;
    name.textContent = `فقط فایل ZIP · حداکثر ${MAX_ZIP_FA}`;
    if (message) toast(message);
  };
  const acceptFile = (file) => {
    if (!file) { resetFile(); return false; }
    committedColorEdits = {};
    updateColorEditBadge();
    if (!/\.zip$/i.test(file.name)) {
      resetFile('فقط فایل ZIP قابل قبول است');
      return false;
    }
    if (file.size > MAX_ZIP) {
      resetFile(`حجم فایل ZIP نباید بیشتر از ${MAX_ZIP_FA} باشد`);
      return false;
    }
    name.textContent = `${file.name} · ${(file.size / 1024 / 1024).toFixed(2)} MB`;
    const colorBtn = $('openColorEditor'); if (colorBtn) colorBtn.disabled = false;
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
      if (file.size > MAX_ZIP) { resetFile(`حجم فایل ZIP نباید بیشتر از ${MAX_ZIP_FA} باشد`); return; }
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


// ---------- per-emoji color editor ----------
let colorEntries = [], draftColorEdits = {}, savedColors = [], selectedColorIndex = 0;
let selectedSourceColor = '', selectedNewColor = '#3B82F6', wheelState = { h: 215, s: .8, v: 1 };
let colorThumbObserver = null, colorPreviewTimer = null, colorWheelReady = false;

const cloneColorEdits = (value) => {
  try { return JSON.parse(JSON.stringify(value || {})); } catch { return {}; }
};
function colorEditCount(value) {
  if (!value || typeof value !== 'object') return 0;
  return Object.values(value).filter((map) => map && Object.entries(map).some(([a, b]) => normalizeHex(a) && normalizeHex(b) && normalizeHex(a) !== normalizeHex(b))).length;
}
function updateColorEditBadge() {
  const button = $('openColorEditor'), summary = $('colorEditsSummary');
  if (button) button.disabled = !($('pack')?.files?.[0]);
  const count = colorEditCount(committedColorEdits);
  if (summary) {
    summary.hidden = !count;
    summary.textContent = count ? `${fa(count)} ایموجی دارای تغییر رنگ` : '';
  }
}
function emojiFileLabel(entry) {
  return String(entry?.name || '').split('/').pop().replace(/\.tgs$/i, '') || 'بدون نام';
}
function hsvToRgb(h, s, v) {
  const c = v * s, x = c * (1 - Math.abs((h / 60) % 2 - 1)), m = v - c;
  let rgb;
  if (h < 60) rgb = [c, x, 0];
  else if (h < 120) rgb = [x, c, 0];
  else if (h < 180) rgb = [0, c, x];
  else if (h < 240) rgb = [0, x, c];
  else if (h < 300) rgb = [x, 0, c];
  else rgb = [c, 0, x];
  return rgb.map((n) => Math.round((n + m) * 255));
}
function rgbToHex(rgb) { return '#' + rgb.map((v) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0')).join('').toUpperCase(); }
function hexToHsv(hex) {
  const h = normalizeHex(hex) || '#3B82F6';
  const r = parseInt(h.slice(1, 3), 16) / 255, g = parseInt(h.slice(3, 5), 16) / 255, b = parseInt(h.slice(5, 7), 16) / 255;
  const max = Math.max(r, g, b), min = Math.min(r, g, b), d = max - min;
  let hue = 0;
  if (d) {
    if (max === r) hue = 60 * (((g - b) / d) % 6);
    else if (max === g) hue = 60 * ((b - r) / d + 2);
    else hue = 60 * ((r - g) / d + 4);
  }
  return { h: (hue + 360) % 360, s: max ? d / max : 0, v: max };
}
function drawColorWheel() {
  const canvas = $('colorWheel');
  if (!canvas) return;
  const ctx2 = canvas.getContext('2d');
  if (!ctx2) return;
  const w = canvas.width, h = canvas.height, cx = w / 2, cy = h / 2, radius = Math.min(w, h) / 2 - 5;
  const image = ctx2.createImageData(w, h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const dx = x - cx, dy = y - cy, dist = Math.sqrt(dx * dx + dy * dy), at = (y * w + x) * 4;
    if (dist <= radius) {
      const hue = (Math.atan2(dy, dx) * 180 / Math.PI + 360) % 360;
      const sat = Math.min(1, dist / radius);
      const rgb = hsvToRgb(hue, sat, wheelState.v);
      image.data[at] = rgb[0]; image.data[at + 1] = rgb[1]; image.data[at + 2] = rgb[2]; image.data[at + 3] = 255;
    } else image.data[at + 3] = 0;
  }
  ctx2.clearRect(0, 0, w, h); ctx2.putImageData(image, 0, 0);
  const angle = wheelState.h * Math.PI / 180, px = cx + Math.cos(angle) * wheelState.s * radius, py = cy + Math.sin(angle) * wheelState.s * radius;
  ctx2.beginPath(); ctx2.arc(px, py, 8, 0, Math.PI * 2); ctx2.lineWidth = 3; ctx2.strokeStyle = '#fff'; ctx2.stroke();
  ctx2.beginPath(); ctx2.arc(px, py, 10.5, 0, Math.PI * 2); ctx2.lineWidth = 1.5; ctx2.strokeStyle = 'rgba(0,0,0,.65)'; ctx2.stroke();
  colorWheelReady = true;
}
function setNewColor(hex) {
  const valid = normalizeHex(hex);
  if (!valid) return;
  wheelState = hexToHsv(valid);
  selectedNewColor = valid;
  const brightness = $('colorBrightness');
  if (brightness) brightness.value = String(Math.max(0, Math.min(100, Math.round(wheelState.v * 100))));
  drawColorWheel();
  $('colorHexValue').textContent = valid;
  $('colorHexValue').style.setProperty('--swatch', valid);
  scheduleColorPreview();
}
function updateColorFromWheel(e) {
  const canvas = $('colorWheel'), rect = canvas.getBoundingClientRect();
  const scaleX = canvas.width / rect.width, scaleY = canvas.height / rect.height;
  const x = (e.clientX - rect.left) * scaleX - canvas.width / 2;
  const y = (e.clientY - rect.top) * scaleY - canvas.height / 2;
  const radius = Math.min(canvas.width, canvas.height) / 2 - 5;
  const distance = Math.min(radius, Math.sqrt(x * x + y * y));
  wheelState.h = (Math.atan2(y, x) * 180 / Math.PI + 360) % 360;
  wheelState.s = distance / radius;
  selectedNewColor = rgbToHex(hsvToRgb(wheelState.h, wheelState.s, wheelState.v));
  drawColorWheel();
  $('colorHexValue').textContent = selectedNewColor;
  scheduleColorPreview();
}
function paintEmojiThumb(canvas, index) {
  if (!canvas || canvas.dataset.rendered === '1') return;
  const entry = colorEntries[index];
  if (!entry) return;
  try {
    const rendered = renderFrame(entry.json, Math.floor((Number(entry.json.ip) || 0) + ((Number(entry.json.op) || 60) - (Number(entry.json.ip) || 0)) * .2), 72, 'rgba(0,0,0,0)');
    const c = canvas.getContext('2d');
    if (c) { c.clearRect(0, 0, canvas.width, canvas.height); c.drawImage(rendered, 0, 0, canvas.width, canvas.height); }
    canvas.dataset.rendered = '1';
  } catch (e) {
    canvas.dataset.rendered = '1';
    canvas.dataset.error = '1';
  }
}
function renderColorEmojiList() {
  const list = $('colorEmojiList');
  if (!list) return;
  const previousScrollTop = list.scrollTop;
  if (colorThumbObserver) { colorThumbObserver.disconnect(); colorThumbObserver = null; }
  list.innerHTML = colorEntries.map((entry, index) => {
    const edits = draftColorEdits[entry.name] || {};
    const changed = Object.entries(edits).some(([a, b]) => normalizeHex(a) && normalizeHex(b) && normalizeHex(a) !== normalizeHex(b));
    return `<button type="button" class="color-emoji-row${index === selectedColorIndex ? ' active' : ''}" data-color-index="${index}">
      <canvas class="color-emoji-thumb" width="72" height="72" data-thumb-index="${index}" aria-hidden="true"></canvas>
      <span class="color-emoji-row-copy"><b>${esc(emojiFileLabel(entry))}</b><small>${fa(entry.colors?.length || 0)} رنگ قابل‌تشخیص</small></span>
      ${changed ? '<span class="color-row-edited">ویرایش‌شده</span>' : ''}
    </button>`;
  }).join('');
  $('colorEmojiCount').textContent = `${fa(colorEntries.length)} ایموجی`;
  list.scrollTop = previousScrollTop;
  const canvases = [...list.querySelectorAll('canvas[data-thumb-index]')];
  if ('IntersectionObserver' in window) {
    colorThumbObserver = new IntersectionObserver((records) => {
      for (const record of records) if (record.isIntersecting) {
        const c = record.target; paintEmojiThumb(c, Number(c.dataset.thumbIndex)); colorThumbObserver?.unobserve(c);
      }
    }, { root: list, rootMargin: '100px' });
    canvases.forEach((c) => colorThumbObserver.observe(c));
  } else canvases.forEach((c) => paintEmojiThumb(c, Number(c.dataset.thumbIndex)));
}
function renderSourceSwatches() {
  const entry = colorEntries[selectedColorIndex], box = $('colorSourceSwatches');
  if (!entry || !box) return;
  if (!entry.colors?.length) { box.innerHTML = '<span class="mut">رنگ قابل‌تغییری در ساختار این ایموجی پیدا نشد.</span>'; return; }
  const edits = draftColorEdits[entry.name] || {};
  box.innerHTML = entry.colors.map((c) => {
    const next = normalizeHex(edits[c.hex] || '');
    return `<button type="button" class="color-source-swatch${selectedSourceColor === c.hex ? ' active' : ''}" data-source-color="${esc(c.hex)}" title="${esc(c.hex)}">
      <i style="--chip:${esc(c.hex)}"></i><span dir="ltr">${esc(c.hex)}</span>${next ? `<span class="color-swatch-arrow">←</span><i class="color-new-chip" style="--chip:${next}"></i>` : ''}
      <small>${fa(Number(c.count) || 0)}×</small>
    </button>`;
  }).join('');
}
function renderColorPreview() {
  const entry = colorEntries[selectedColorIndex], canvas = $('colorPreviewCanvas');
  if (!entry || !canvas) return;
  try {
    const json = JSON.parse(entry.text);
    const edits = { ...(draftColorEdits[entry.name] || {}) };
    if (selectedSourceColor && selectedNewColor !== selectedSourceColor) edits[selectedSourceColor] = selectedNewColor;
    applyColorEditsToJson(json, edits);
    const previewFrame = Math.floor((Number(json.ip) || 0) + ((Number(json.op) || 60) - (Number(json.ip) || 0)) * .2);
    const rendered = renderFrame(json, previewFrame, 256, 'rgba(0,0,0,0)');
    const c = canvas.getContext('2d');
    if (c) { c.clearRect(0, 0, canvas.width, canvas.height); c.drawImage(rendered, 0, 0, canvas.width, canvas.height); }
  } catch (e) {
    console.warn('color preview failed', e);
    $('colorEditorMessage').textContent = 'پیش‌نمایش این ایموجی در مرورگر قابل رندر نیست؛ فایل اصلی دست‌نخورده می‌ماند.';
  }
}
function scheduleColorPreview() {
  clearTimeout(colorPreviewTimer);
  colorPreviewTimer = setTimeout(renderColorPreview, 110);
}
function renderColorSelection() {
  const entry = colorEntries[selectedColorIndex];
  if (!entry) return;
  $('colorSelectedName').textContent = emojiFileLabel(entry);
  const edits = draftColorEdits[entry.name] || {};
  const changed = Object.entries(edits).some(([a, b]) => normalizeHex(a) && normalizeHex(b) && normalizeHex(a) !== normalizeHex(b));
  $('colorSelectedChanged').hidden = !changed;
  renderSourceSwatches();
  renderColorPreview();
  renderColorEmojiList();
}
function selectEmoji(index) {
  if (!Number.isInteger(index) || !colorEntries[index]) return;
  selectedColorIndex = index;
  const entry = colorEntries[index], colors = entry.colors || [];
  selectedSourceColor = colors[0]?.hex || '';
  selectedNewColor = selectedSourceColor ? normalizeHex(draftColorEdits[entry.name]?.[selectedSourceColor] || selectedSourceColor) : '#3B82F6';
  setNewColor(selectedNewColor);
  renderColorSelection();
}
function renderColorPresets() {
  const box = $('colorPresets');
  if (!box) return;
  box.innerHTML = COLOR_PRESETS.map((p) => `<button type="button" class="color-preset" data-preset-hex="${p.hex}" title="${p.name}"><i style="--chip:${p.hex}"></i><span>${p.name}</span></button>`).join('');
}
function renderSavedColors() {
  const box = $('savedColorList');
  if (!box) return;
  if (!savedColors.length) { box.innerHTML = '<span class="mut">هنوز رنگی ذخیره نکرده‌ای.</span>'; return; }
  box.innerHTML = savedColors.map((c) => `<div class="saved-color-item">
    <button type="button" class="saved-color-select" data-saved-hex="${esc(c.hex)}" title="انتخاب ${esc(c.hex)}"><i style="--chip:${esc(c.hex)}"></i><span><b>${esc(c.name || c.hex)}</b><small dir="ltr">${esc(c.hex)}</small></span></button>
    <button type="button" class="saved-color-delete" data-saved-delete="${esc(c.id)}" aria-label="حذف رنگ">×</button>
  </div>`).join('');
}
async function loadSavedColors() {
  const r = await api('/api/me/colors');
  if (!r.ok) throw new Error(r.j?.error || 'دریافت رنگ‌های ذخیره‌شده ناموفق بود');
  savedColors = Array.isArray(r.j.colors) ? r.j.colors : [];
  renderSavedColors();
}
function applyCurrentColor() {
  const entry = colorEntries[selectedColorIndex];
  if (!entry || !selectedSourceColor) { toast('ابتدا یکی از رنگ‌های اصلی ایموجی را انتخاب کن'); return; }
  const map = { ...(draftColorEdits[entry.name] || {}) };
  if (selectedNewColor === selectedSourceColor) delete map[selectedSourceColor];
  else map[selectedSourceColor] = selectedNewColor;
  if (Object.keys(map).length) draftColorEdits[entry.name] = map;
  else delete draftColorEdits[entry.name];
  $('colorEditorMessage').textContent = 'تغییر رنگ در پیش‌نمایش اعمال شد؛ برای ثبت نهایی تأیید تغییرات را بزن.';
  renderColorSelection();
  toast('تغییر رنگ در پیش‌نمایش اعمال شد');
}
async function saveCurrentColor() {
  if (!selectedNewColor) return;
  const button = $('saveCurrentColor'); button.disabled = true;
  try {
    const r = await api('/api/me/colors', { method: 'POST', body: JSON.stringify({ hex: selectedNewColor, name: selectedNewColor }) });
    if (!r.ok) throw new Error(r.j?.error || 'ذخیره رنگ انجام نشد');
    await loadSavedColors();
    toast(r.j.already_saved ? 'این رنگ قبلاً ذخیره شده است' : 'رنگ در حساب شما ذخیره شد ✓');
  } catch (e) { toast(e.message || 'ذخیره رنگ ناموفق بود'); }
  finally { button.disabled = false; }
}
async function deleteSavedColor(id) {
  if (!/^[a-f0-9]{32}$/.test(id)) return;
  try {
    const r = await api('/api/me/colors/' + id, { method: 'DELETE' });
    if (!r.ok) throw new Error(r.j?.error || 'حذف رنگ انجام نشد');
    savedColors = savedColors.filter((c) => c.id !== id);
    renderSavedColors(); toast('رنگ ذخیره‌شده حذف شد');
  } catch (e) { toast(e.message || 'حذف رنگ ناموفق بود'); }
}
function closeColorModal(discard = true) {
  const modal = $('colorModal');
  if (!modal) return;
  if (discard) draftColorEdits = cloneColorEdits(committedColorEdits);
  modal.hidden = true; modal.setAttribute('aria-hidden', 'true');
  document.body.classList.remove('color-modal-open');
  if (colorThumbObserver) { colorThumbObserver.disconnect(); colorThumbObserver = null; }
}
async function openColorModal() {
  const file = $('pack')?.files?.[0];
  if (!file) { toast('ابتدا فایل ZIP را انتخاب کن'); return; }
  const button = $('openColorEditor'); button.disabled = true;
  button.textContent = 'در حال خواندن ایموجی‌ها…';
  try {
    const entries = await readPack(await file.arrayBuffer());
    colorEntries = entries.map((entry) => ({ ...entry, colors: extractLottieColors(entry.json) }));
    draftColorEdits = cloneColorEdits(committedColorEdits);
    selectedColorIndex = 0;
    savedColors = [];
    try { await loadSavedColors(); } catch (e) { savedColors = []; renderSavedColors(); toast(e.message || 'رنگ‌های ذخیره‌شده بارگذاری نشدند'); }
    const modal = $('colorModal');
    modal.hidden = false; modal.setAttribute('aria-hidden', 'false');
    document.body.classList.add('color-modal-open');
    renderColorPresets();
    renderColorEmojiList();
    if (colorEntries.length) selectEmoji(0);
    else $('colorEmojiList').innerHTML = '<div class="empty">ایموجی‌ای در ZIP پیدا نشد.</div>';
    $('colorEditorMessage').textContent = 'تغییرات تا زمان تأیید فقط پیش‌نویس هستند.';
    $('cancelColorEdits').focus();
  } catch (e) {
    console.error('open color editor failed', e);
    toast(e.message || 'خواندن ایموجی‌های ZIP ناموفق بود');
  } finally {
    button.disabled = !($('pack')?.files?.[0]);
    button.innerHTML = '<span aria-hidden="true">🎨</span> تغییر رنگ ایموجی‌ها';
  }
}
function setupColorEditor() {
  const open = $('openColorEditor'), modal = $('colorModal');
  if (!open || !modal || open.dataset.ready) return;
  open.dataset.ready = '1';
  open.addEventListener('click', openColorModal);
  modal.querySelectorAll('[data-color-close]').forEach((el) => el.addEventListener('click', () => closeColorModal(true)));
  $('cancelColorEdits').addEventListener('click', () => closeColorModal(true));
  $('confirmColorEdits').addEventListener('click', () => {
    committedColorEdits = cloneColorEdits(draftColorEdits);
    updateColorEditBadge();
    closeColorModal(false);
    toast(colorEditCount(committedColorEdits) ? 'تغییرات رنگ ذخیره شد؛ با تحلیل و شروع روی پک اعمال می‌شود' : 'ویرایش رنگی ثبت نشد');
  });
  $('colorEmojiList').addEventListener('click', (e) => {
    const row = e.target.closest('[data-color-index]');
    if (row) selectEmoji(Number(row.dataset.colorIndex));
  });
  $('colorSourceSwatches').addEventListener('click', (e) => {
    const button = e.target.closest('[data-source-color]');
    if (!button) return;
    selectedSourceColor = normalizeHex(button.dataset.sourceColor);
    const entry = colorEntries[selectedColorIndex];
    selectedNewColor = normalizeHex(draftColorEdits[entry?.name]?.[selectedSourceColor] || selectedSourceColor) || selectedSourceColor;
    setNewColor(selectedNewColor);
    renderSourceSwatches();
  });
  $('colorPresets').addEventListener('click', (e) => {
    const button = e.target.closest('[data-preset-hex]');
    if (button) setNewColor(button.dataset.presetHex);
  });
  $('savedColorList').addEventListener('click', (e) => {
    const del = e.target.closest('[data-saved-delete]');
    if (del) { deleteSavedColor(del.dataset.savedDelete); return; }
    const pick = e.target.closest('[data-saved-hex]');
    if (pick) setNewColor(pick.dataset.savedHex);
  });
  $('saveCurrentColor').addEventListener('click', saveCurrentColor);
  $('applyCurrentColor').addEventListener('click', applyCurrentColor);
  const wheel = $('colorWheel');
  let dragging = false;
  wheel.addEventListener('pointerdown', (e) => { dragging = true; wheel.setPointerCapture?.(e.pointerId); updateColorFromWheel(e); });
  wheel.addEventListener('pointermove', (e) => { if (dragging) updateColorFromWheel(e); });
  wheel.addEventListener('pointerup', () => { dragging = false; });
  wheel.addEventListener('pointercancel', () => { dragging = false; });
  wheel.addEventListener('keydown', (e) => {
    const step = e.shiftKey ? 0.1 : 0.025;
    if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
      e.preventDefault(); wheelState.h = (wheelState.h + (e.key === 'ArrowRight' ? 3 : -3) + 360) % 360;
    } else if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
      e.preventDefault(); wheelState.s = Math.max(0, Math.min(1, wheelState.s + (e.key === 'ArrowUp' ? step : -step)));
    } else return;
    selectedNewColor = rgbToHex(hsvToRgb(wheelState.h, wheelState.s, wheelState.v));
    drawColorWheel(); $('colorHexValue').textContent = selectedNewColor; scheduleColorPreview();
  });
  $('colorBrightness').addEventListener('input', (e) => {
    wheelState.v = Math.max(0, Math.min(1, Number(e.target.value) / 100));
    selectedNewColor = rgbToHex(hsvToRgb(wheelState.h, wheelState.s, wheelState.v));
    drawColorWheel(); $('colorHexValue').textContent = selectedNewColor; scheduleColorPreview();
  });
  window.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !$('colorModal').hidden) closeColorModal(true); });
  setNewColor(selectedNewColor);
  updateColorEditBadge();
}

// Keep AI vision payloads under the Worker/D1 request budget, even for unusually detailed packs.
async function shrinkAiImages(images) {
  const sizeOf = (arr) => arr.reduce((n, x) => n + String(x || '').length, 0);
  if (sizeOf(images) <= 1_150_000) return images;
  if (typeof createImageBitmap !== 'function') throw new Error('حجم تصاویر تحلیل زیاد است؛ مرورگر را به‌روز کن و دوباره تلاش کن');
  let current = images;
  for (const [maxDim, quality] of [[192, 0.58], [160, 0.48]]) {
    const next = [];
    for (const dataUrl of current) {
      const match = /^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=]+)$/.exec(dataUrl);
      if (!match) throw new Error('یکی از تصاویر تحلیل قابل فشرده‌سازی نیست');
      const bin = atob(match[2]), bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      const bmp = await createImageBitmap(new Blob([bytes], { type: match[1] }));
      try {
        const scale = Math.min(1, maxDim / Math.max(bmp.width, bmp.height));
        const canvas = document.createElement('canvas');
        canvas.width = Math.max(1, Math.round(bmp.width * scale));
        canvas.height = Math.max(1, Math.round(bmp.height * scale));
        const ctx = canvas.getContext('2d');
        if (!ctx) throw new Error('فشرده‌سازی تصاویر تحلیل در این مرورگر ممکن نیست');
        ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, canvas.width, canvas.height);
        ctx.drawImage(bmp, 0, 0, canvas.width, canvas.height);
        next.push(canvas.toDataURL('image/jpeg', quality));
      } finally { bmp.close?.(); }
    }
    current = next;
    if (sizeOf(current) <= 1_250_000) return current;
  }
  throw new Error('حجم تصاویر تحلیل هنوز زیاد است؛ یک پک کوچک‌تر انتخاب کن');
}

// ---------- create job ----------
const val = (id) => $(id).value;
let busyCreating = false;
$('go').onclick = async () => {
  const f = $('pack').files[0];
  const settings = { brand: val('brand'), logoText: val('logoText'), soldText: val('soldText'), font: val('font'), remove: val('remove'), brandScale: +val('brandScale') || 100, logoScale: +val('logoScale') || 100, soldScale: +val('soldScale') || 100, italic: $('italic').checked, logoInvert: $('logoInvert').checked, dedupe: $('dedupe').checked, notes: val('notes') };
  const logoFile = $('logoFile').files[0] || null, fontFile = $('fontFile').files[0] || null;
  const colorEdits = cloneColorEdits(committedColorEdits);
  const hasTextChanges = !!(settings.brand.trim() || settings.logoText.trim() || logoFile || settings.soldText.trim() || settings.notes.trim());
  const colorOnly = hasColorEdits(colorEdits) && !hasTextChanges;
  const msg = (t) => { $('msg').textContent = t; };
  if (busyCreating) return;
  if (curStatus() !== 'active') return msg(BANNER[curStatus()] || 'اجازه‌ی استفاده نداری');
  if (!f) return msg('اول فایل zip را انتخاب کن');
  if (!hasTextChanges && !hasColorEdits(colorEdits)) return msg('حداقل یک تغییر در نام، لوگو، متن یا رنگ انجام بده');
  if (f.size > MAX_ZIP) return msg(`حجم zip بیش از ${MAX_ZIP_FA} است`);
  if (settings.font === 'custom' && !fontFile) return msg('برای فونت دلخواه، فایل فونت را انتخاب کن');
  if (logoFile && (logoFile.size > MAX_ASSET_BYTES || !['image/png','image/jpeg','image/webp'].includes(logoFile.type) && !/\.(png|jpe?g|webp)$/i.test(logoFile.name))) return msg('تصویر لوگو باید PNG، JPG یا WebP و حداکثر ۱۰ مگابایت باشد');
  if (fontFile && (fontFile.size > MAX_ASSET_BYTES || !/\.(ttf|otf|woff2?)$/i.test(fontFile.name))) return msg('فایل فونت باید TTF، OTF، WOFF یا WOFF2 و حداکثر ۱۰ مگابایت باشد');
  busyCreating = true; $('go').disabled = true;
  let stagedId = null, serverConfirmed = false, preserveStaged = false;
  try {
    // Refresh the server-controlled feature flag immediately before a new job starts.
    await refreshMe();
    msg('در حال خواندن پک…');
    const buf = await f.arrayBuffer();
    const entries = await readPack(buf);
    let cands = [], rawImages = [], frameImages = 0;
    if (colorOnly) {
      // Pure color jobs need no model call: the local Lottie color pipeline performs the full edit.
      msg('تغییر رنگ آماده است؛ بدون مصرف درخواست هوش مصنوعی ثبت می‌شود…');
    } else {
      msg('در حال تحلیل ساختار…');
      const analysed = await analyse(entries);
      cands = analysed.cands; rawImages = analysed.images; frameImages = analysed.frameImages;
      if (!cands.length) throw new Error('در این پک متن یا لوگوی قابل‌تشخیص پیدا نشد');
    }
    // In client-heavy mode, keep the full ZIP/Lottie work local and send AI only
    // the small candidate previews it must classify. Legacy mode keeps all frame previews.
    let aiCandidates = cands, aiImages = rawImages, aiFrameImages = frameImages;
    if (localProcessingMode) {
      aiImages = [];
      aiCandidates = cands.map((c) => {
        const source = rawImages[c.img];
        if (typeof source !== 'string') throw new Error('تصویر یکی از اجزای تحلیل پیدا نشد');
        const index = aiImages.length;
        aiImages.push(source);
        return { ...c, img: index };
      });
      aiFrameImages = 0;
    }
    const images = await shrinkAiImages(aiImages);
    msg(colorOnly ? 'در حال ثبت کار تغییر رنگ…' : 'ارسال تحلیل سبک برای هوش مصنوعی…');
    let jid = crypto.randomUUID().replace(/-/g, '').toLowerCase();
    const requestedJid = jid;
    stagedId = jid;
    const localCreatedAt = Math.floor(nowSec());
    const localJob = { id: jid, name: f.name, created: Date.now(), created_at: localCreatedAt, status: 'queued', settings, color_edits: colorEdits, built: false };
    // Persist browser-only source files first. If storage is unavailable, no server reservation is created.
    await idb.set(jid + ':pack', buf);
    if (logoFile) await idb.set(jid + ':logo', logoFile);
    if (fontFile) await idb.set(jid + ':font', fontFile);
    await idb.set('meta:' + jid, { owner: me.username, owner_id: me.id, created_at: localCreatedAt, job: localJob });
    const body = { id: requestedJid, request: { brand: settings.brand, logoText: settings.logoText, hasLogoImage: !!logoFile, soldText: settings.soldText, notes: settings.notes, color_only: colorOnly },
      summary: { frameImages: aiFrameImages, candidates: aiCandidates.map((c) => ({ sig: c.sig, files: c.files, shapes: c.shapes, w: c.w, h: c.h, fill: c.fill, img: c.img })) }, images };
    let r;
    try { r = await api('/api/jobs', { method: 'POST', body: JSON.stringify(body) }); }
    catch { r = null; }
    if (!r?.ok) {
      // A timeout/5xx can happen after D1 accepted the job. Probe using the client-generated ID.
      if (r?.j?.code === 'duplicate') {
        await deleteLocalArtifacts(jid); stagedId = null;
        throw new Error(r.j.error || 'شناسه کار تکراری است؛ دوباره تلاش کن');
      }
      const probe = await api('/api/jobs/' + jid).catch(() => null);
      if (probe?.ok) r = { ok: true, j: { id: jid, created_at: probe.j.created_at } };
      else if (probe?.status === 404 || (r && r.status >= 400 && r.status < 500)) {
        await deleteLocalArtifacts(jid); stagedId = null;
        if (r?.status === 403) refreshMe();
        throw new Error(r?.j?.error || 'کار در سرور ثبت نشد؛ دوباره تلاش کن');
      } else {
        preserveStaged = true;
        if (!jobs.some((x) => x.id === jid)) jobs.unshift(localJob);
        saveJobs();
        throw new Error('وضعیت ثبت به‌دلیل قطعی ارتباط مشخص نشد؛ فایل‌های اصلی نگهداری شدند. چند لحظه بعد صفحه را تازه کن.');
      }
    }
    // The Worker is authoritative for the job ID. Older Worker builds may have
    // generated a new ID even when the browser supplied one; move all staged files
    // before polling/building so every request targets the same D1 row.
    serverConfirmed = true;
    const canonicalId = String(r.j?.id || jid).toLowerCase();
    if (!/^[a-f0-9]{32}$/.test(canonicalId)) {
      preserveStaged = true;
      if (!jobs.some((x) => x.id === jid)) jobs.unshift(localJob);
      saveJobs();
      throw new Error('سرور شناسه معتبر برای کار برنگرداند؛ فایل‌های اصلی حفظ شدند. گزارش کار را در پنل بررسی کن');
    }
    if (canonicalId !== jid) {
      const previousId = jid;
      try {
        await rekeyLocalJob(previousId, canonicalId, localJob);
      } catch (moveError) {
        // Do not discard the staged source files if IndexedDB re-keying fails.
        preserveStaged = true;
        localJob.storage_id = previousId;
        localJob.id = canonicalId;
        localJob.error = 'شناسه کار با سرور هماهنگ شد، اما انتقال فایل‌های محلی کامل نشد؛ صفحه را باز نگه دار و ZIP را پس از ساخت دانلود کن.';
        try {
          const oldMeta = await idb.get('meta:' + previousId);
          if (oldMeta) {
            oldMeta.job = { ...(oldMeta.job || {}), ...localJob };
            oldMeta.server_id = canonicalId;
            await idb.set('meta:' + previousId, oldMeta);
          }
        } catch {}
        if (!jobs.some((x) => x.id === canonicalId)) jobs.unshift(localJob);
        saveJobs();
        throw new Error(localJob.error);
      }
      jid = canonicalId;
      stagedId = canonicalId;
    }
    localJob.id = jid;
    const createdAt = Number(r.j.created_at) || localCreatedAt;
    localJob.created_at = createdAt;
    if (!jobs.some((x) => x.id === jid)) jobs.unshift(localJob);
    saveJobs();
    try {
      const meta = await idb.get('meta:' + jid);
      if (meta) { meta.created_at = createdAt; meta.job = localJob; await idb.set('meta:' + jid, meta); }
    } catch (e) { console.warn('job metadata update deferred; IndexedDB recovery will use its original record', e); }
    msg(r.j.queue_pending ? 'ثبت شد؛ پردازش در صف بازیابی قرار گرفت ✓' : 'ثبت شد. می‌توانی صفحه را ببندی ✓'); render(); poll(); refreshMe();
  } catch (e) {
    if (stagedId && !serverConfirmed && !preserveStaged) await deleteLocalArtifacts(stagedId).catch(() => {});
    msg('خطا: ' + e.message); console.error(e);
  }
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
      const r = await apiWithNotFoundRetry('/api/jobs/' + j.id, undefined, 3);
      if (r.status === 401) return;
      if (r.status === 404) {
        const rawCreated = Number(j.created_at || 0);
        const createdSec = rawCreated > 1e12 ? rawCreated / 1000 : rawCreated;
        const age = createdSec > 0 ? nowSec() - createdSec : Infinity;
        if (age >= 0 && age < 300) {
          // A newly accepted job can briefly be invisible while a deployment/replica
          // catches up. Keep it pending; don't turn a transient 404 into a false failure.
          pending = true;
          j.error = 'در حال همگام‌سازی کار با سرور…';
          continue;
        }
        j.status = 'failed';
        j.error = r.j?.error || 'این کار در سرور ثبت نشده یا مهلت نگهداری آن تمام شده است';
        continue;
      }
      if (r.status === 410) {
        j.status = 'failed';
        j.error = r.j?.error || 'مهلت نگهداری این کار تمام شده است';
        continue;
      }
      const s = r.j;
      if (s.status === 'plan_ready' && j.status !== 'plan_ready') becameReady = true;
      if (s.status === 'failed' && j.status !== 'failed') quotaChanged = true;
      j.status = s.status; j.error = s.status === 'failed' || s.status === 'waiting_keys' ? s.error : ''; if (s.plan) { j.plan = s.plan; j.notes = s.plan.notes; }
    } catch { pending = true; continue; }
    if (!['plan_ready', 'failed'].includes(j.status)) pending = true;
  }
  saveJobs(); await render();
  if (becameReady || quotaChanged) refreshMe();
  for (const j of jobs) if (j.status === 'plan_ready' && !j.built && !ui.get(j.id)?.tried) { await buildJob(j); }
  if (pending) pollTimer = setTimeout(poll, 4000);
}

async function buildJob(j) {
  if (building) return;
  building = true;
  ui.set(j.id, { building: true, tried: true, text: 'در حال ساخت فایل نهایی…' });
  await render();
  try {
    const storageId = j.storage_id || j.id;
    let existing = await getLocalResult(storageId);
    if (existing?.zip && !existing.completed) {
      await completeJob(j, existing);
      return;
    }
    if (existing?.completed) { j.built = true; return; }
    if (!j.plan) {
      const s = await apiWithNotFoundRetry('/api/jobs/' + j.id, undefined, 3);
      if (!s.ok) throw new Error(s.j?.error || 'دریافت طرح تحلیل ناموفق بود');
      j.plan = s.j.plan;
    }
    const buf = await idb.get(storageId + ':pack');
    if (!buf) throw new Error('فایل اصلی پک در این مرورگر پیدا نشد؛ با همان مرورگر و دستگاه برگرد');
    const entries = await readPack(buf);
    const colorReplacementCount = applyColorEditsToEntries(entries, j.color_edits || {});
    if (hasColorEdits(j.color_edits) && !colorReplacementCount) throw new Error('رنگ‌های انتخاب‌شده با رنگ‌های اصلی این فایل مطابقت ندارند؛ دوباره صفحه تغییر رنگ را باز کن');
    const logoFile = await idb.get(storageId + ':logo'), fontFile = await idb.get(storageId + ':font');
    const { blob, report, files, fixedTiles } = await build({
      entries, plan: j.plan, settings: j.settings, logoFile, fontFile,
      onProgress: (t) => { ui.set(j.id, { building: true, tried: true, text: t }); }
    });
    if (!(blob instanceof Blob) || !blob.size) throw new Error('فایل ZIP خروجی خالی ساخته شد');
    if (colorReplacementCount) report.unshift({ name: 'تغییر رنگ', changed: colorReplacementCount, skipped: '' });
    if (fixedTiles?.length) report.unshift({ name: 'اصلاح خودکار', skipped: 'جابه‌جایی تکه‌ها اصلاح شد: ' + fixedTiles.map((n) => n.split('/').pop()).join(', ') });

    // Save ZIP before optional preview rendering, so a preview error cannot destroy the result.
    const result = { zip: blob, preview: null, report, at: Date.now(), completed: false, previewError: '' };
    try { await idb.set(j.id + ':result', result); volatileResults.delete(j.id); }
    catch (storageErr) { result.storageWarning = 'فضای ذخیره‌سازی مرورگر کافی نیست؛ ZIP فقط تا زمانی که این صفحه باز است نگهداری می‌شود. آن را همین حالا دانلود کن.'; volatileResults.set(j.id, result); console.warn('IndexedDB is full; keeping ZIP in memory', storageErr); }
    j.error = ''; saveJobs();

    try {
      const preview = await previewSheet(files);
      if (preview) result.preview = preview;
      else result.previewError = 'ساخت تصویر پیش‌نمایش در این مرورگر ممکن نشد؛ فایل ZIP همچنان قابل استفاده است.';
    } catch (previewErr) {
      result.previewError = 'ساخت پیش‌نمایش ناموفق بود: ' + String(previewErr?.message || previewErr).slice(0, 180);
      console.warn('preview generation failed; ZIP is preserved', previewErr);
    }
    try { await idb.set(j.id + ':result', result); volatileResults.delete(j.id); }
    catch (storageErr) { volatileResults.set(j.id, result); console.warn('preview could not be persisted; ZIP remains in memory', storageErr); }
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
