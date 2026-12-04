// Public entry point: theme, login screen and boot. The application itself (app.js, lib/*, vendor/*)
// is only served by the server to logged-in users and is loaded after login.
const $ = (id) => document.getElementById(id);

// ---------- theme + toast ----------
function applyTheme(t) {
  document.documentElement.dataset.theme = t;
  try { localStorage.setItem('theme', t); } catch {}
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.content = t === 'dark' ? '#100d22' : '#faf7ff';
  document.querySelectorAll('[data-theme-toggle]').forEach((b) => {
    const glyph = t === 'dark' ? '☀' : '☾';
    const icon = b.querySelector('.nav-ico');
    if (icon) icon.textContent = glyph;
    else b.textContent = glyph;
    b.setAttribute('aria-label', t === 'dark' ? 'فعال‌کردن تم روشن' : 'فعال‌کردن تم تاریک');
    b.title = t === 'dark' ? 'تم روشن' : 'تم تاریک';
  });
}
(() => {
  let t; try { t = localStorage.getItem('theme'); } catch {}
  applyTheme(t || (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'));
  document.addEventListener('click', (e) => { if (e.target.closest('[data-theme-toggle]')) applyTheme(document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark'); });
})();
document.addEventListener('click', (e) => {
  const b = e.target.closest('[data-scroll]');
  if (!b) return;
  const target = document.getElementById(b.dataset.scroll);
  if (!target) return;
  target.scrollIntoView({ behavior: 'smooth', block: 'start' });
  document.querySelectorAll('.mobile-nav .nav-item[data-scroll]').forEach((x) => x.classList.toggle('active', x === b));
});
function toast(t) {
  const d = document.createElement('div'); d.className = 'toast'; d.textContent = t; $('toast').appendChild(d);
  setTimeout(() => d.remove(), 3200);
}

// ---------- api ----------
let silent401 = false, pub = {}, app = null, vendorsLoaded = false;
async function api(path, opts = {}) {
  const r = await fetch(path, { ...opts, credentials: 'same-origin', headers: { ...(opts.body ? { 'content-type': 'application/json' } : {}), ...(opts.headers || {}) } });
  let j = {}; try { j = await r.json(); } catch {}
  if (r.status === 401 && j.code === 'auth' && !silent401) showLogin('نشست تو تمام شد؛ دوباره وارد شو');
  return { ok: r.ok, status: r.status, j };
}

// ---------- views ----------
function setTelegram(a, idEl, box) {
  const id = (pub.telegram_id || '').trim(), link = (pub.telegram_link || '').trim();
  const on = !!(id || link);
  if (box) box.hidden = !on;
  a.hidden = !on;
  if (!on) return;
  a.href = link || '#';
  idEl.textContent = id || link.replace(/^https?:\/\//, '');
}
function showLogin(msg) {
  app?.stop?.();
  $('appView').hidden = true; $('boot').hidden = true; $('loginView').hidden = false;
  setTelegram($('tgLink'), $('tgId'), $('buy'));
  $('lerr').textContent = msg || '';
  $('lp').value = '';
  setTimeout(() => $('lu').focus(), 50);
}
const loadScript = (src) => new Promise((res, rej) => { const s = document.createElement('script'); s.src = src; s.onload = res; s.onerror = () => rej(new Error('load failed: ' + src)); document.head.appendChild(s); });
async function launch(data) {
  pub = { telegram_id: data.telegram_id, telegram_link: data.telegram_link };
  try {
    if (!vendorsLoaded) { for (const f of ['vendor/pako.min.js', 'vendor/jszip.min.js', 'vendor/lottie_canvas.min.js']) await loadScript('/' + f); vendorsLoaded = true; }
    app ||= await import('./app.js');
  } catch (e) { console.error(e); showLogin('بارگذاری برنامه ناموفق بود؛ صفحه را تازه کن و دوباره وارد شو'); return; }
  $('boot').hidden = true; $('loginView').hidden = true; $('appView').hidden = false;
  app.start({ data, api, toast, setTelegram, showLogin });
}

// ---------- login / logout ----------
$('lpToggle').onclick = () => { const p = $('lp'); const show = p.type === 'password'; p.type = show ? 'text' : 'password'; $('lpToggle').textContent = show ? 'پنهان' : 'نمایش'; };
$('loginForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const btn = $('lbtn'); btn.disabled = true; $('lerr').textContent = '';
  try {
    silent401 = true;
    const r = await api('/api/auth/login', { method: 'POST', body: JSON.stringify({ username: $('lu').value, password: $('lp').value }) });
    if (!r.ok) { $('lerr').textContent = r.j.error || 'خطا در ورود'; return; }
    const m = await api('/api/me');
    if (!m.ok) { $('lerr').textContent = 'ورود انجام شد اما نشست ذخیره نشد؛ کوکی مرورگر را فعال کن'; return; }
    await launch(m.j);
  } catch { $('lerr').textContent = 'اتصال به سرور برقرار نشد'; }
  finally { silent401 = false; btn.disabled = false; }
});
$('logout').onclick = async () => { await api('/api/auth/logout', { method: 'POST' }); location.reload(); };

// ---------- boot ----------
(async () => {
  try {
    silent401 = true;
    const [m, p] = await Promise.all([api('/api/me'), api('/api/public')]);
    silent401 = false;
    pub = p.j || {};
    if (m.ok) await launch(m.j);
    else showLogin(m.status === 500 || m.j?.code === 'disabled' ? m.j.error : '');
  } catch { silent401 = false; showLogin('اتصال به سرور برقرار نشد'); }
})();
