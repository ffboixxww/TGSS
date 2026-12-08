const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fa = (n) => Number(n).toLocaleString('fa-IR');
const DAY = 86400, HOUR = 3600;

function applyTheme(t) {
  document.documentElement.dataset.theme = t;
  try { localStorage.setItem('theme', t); } catch {}
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.content = t === 'dark' ? '#080f1d' : '#f3f6fd';
  document.querySelectorAll('[data-theme-toggle]').forEach((b) => {
    b.textContent = t === 'dark' ? '☀' : '☾';
    b.setAttribute('aria-label', t === 'dark' ? 'فعال‌کردن تم روشن' : 'فعال‌کردن تم تاریک');
  });
}
(() => { let t; try { t = localStorage.getItem('theme'); } catch {} applyTheme(t || (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light')); document.addEventListener('click', (e) => { if (e.target.closest('[data-theme-toggle]')) applyTheme(document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark'); }); })();
function toast(t) { const d = document.createElement('div'); d.className = 'toast'; d.textContent = t; $('toast').appendChild(d); setTimeout(() => d.remove(), 3000); }

let serverOffset = 0;
const nowSec = () => (Date.now() + serverOffset) / 1000;
function fmtRemaining(sec) {
  if (sec <= 0) return 'تمام شده';
  const d = Math.floor(sec / DAY), h = Math.floor((sec % DAY) / HOUR), m = Math.floor((sec % HOUR) / 60);
  if (d > 0) return `${fa(d)} روز${h ? ` و ${fa(h)} ساعت` : ''}`;
  if (h > 0) return `${fa(h)} ساعت${m ? ` و ${fa(m)} دقیقه` : ''}`;
  return `${fa(Math.max(1, m))} دقیقه`;
}
const fmtDate = (s) => (s ? new Date(s * 1000).toLocaleString('fa-IR', { dateStyle: 'short', timeStyle: 'short' }) : '—');
const fmtDur = (s) => (s % DAY === 0 ? `${fa(s / DAY)} روز` : s % HOUR === 0 ? `${fa(s / HOUR)} ساعت` : `${fa(Math.round(s / DAY * 10) / 10)} روز`);

let hideBoot = () => { $('boot').hidden = true; };
async function api(path, method = 'GET', body) {
  let r;
  try {
    r = await fetch('/api/admin/' + path, { method, credentials: 'same-origin', cache: 'no-store', headers: body ? { 'content-type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined });
  } catch {
    return { ok: false, status: 0, error: 'ارتباط با سرور برقرار نشد' };
  }
  const j = await r.json().catch(() => ({}));
  if (r.status === 401 && path !== 'login') showLogin();
  return { ok: r.ok, status: r.status, ...j };
}
function showLogin() { $('modalRoot').replaceChildren(); hideBoot(); $('panel').hidden = true; $('login').hidden = false; setTimeout(() => $('pw').focus(), 50); }
function showPanel() { hideBoot(); $('login').hidden = true; $('panel').hidden = false; }

// ---------- tabs ----------
$('tabs').addEventListener('click', (e) => {
  const b = e.target.closest('button'); if (!b) return;
  for (const x of $('tabs').children) x.classList.toggle('on', x === b);
  for (const t of ['users', 'keys', 'settings']) $('t_' + t).hidden = t !== b.dataset.t;
  if (b.dataset.t === 'keys') loadKeys(); if (b.dataset.t === 'settings') loadSettings(); if (b.dataset.t === 'users') loadUsers();
});

// ---------- modal ----------
function modal(html, onMount) {
  const root = $('modalRoot'); root.innerHTML = `<div class="modal"><div class="m">${html}</div></div>`;
  const close = () => { root.innerHTML = ''; };
  root.firstElementChild.addEventListener('mousedown', (e) => { if (e.target === root.firstElementChild) close(); });
  onMount?.(root.firstElementChild, close);
  return close;
}
const copyText = async (t) => { try { await navigator.clipboard.writeText(t); toast('کپی شد ✓'); } catch { toast('کپی نشد؛ دستی انتخاب کن'); } };

// ---------- users ----------
let users = [], filter = 'all', query = '';
const STATUS_FA = { active: 'فعال', expired: 'منقضی', exhausted: 'سهمیه تمام', disabled: 'غیرفعال' };
const randPass = () => { const al = 'abcdefghjkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789'; const r = crypto.getRandomValues(new Uint8Array(10)); return [...r].map((x) => al[x % al.length]).join(''); };
// status is recomputed against "now" so a user that expired while the page was open shows correctly
const stOf = (u) => (!u.enabled ? 'disabled' : u.expires_at <= nowSec() ? 'expired' : u.packs_used >= u.pack_limit ? 'exhausted' : 'active');

async function loadUsers() {
  const r = await api('users'); if (!r.ok) return;
  users = r.users; serverOffset = r.now * 1000 - Date.now(); renderUsers();
}
function renderUsers() {
  const cnt = { all: users.length, active: 0, expired: 0, exhausted: 0, disabled: 0 };
  for (const u of users) cnt[stOf(u)]++;
  $('sum').innerHTML = [['کل کاربران', cnt.all], ['فعال', cnt.active], ['منقضی', cnt.expired], ['سهمیه تمام / غیرفعال', cnt.exhausted + cnt.disabled]].map(([k, v]) => `<div class="sum"><div class="v">${fa(v)}</div><div class="k">${k}</div></div>`).join('');
  for (const b of $('filters').querySelectorAll('.pill')) b.classList.toggle('on', b.dataset.f === filter);
  const list = users.filter((u) => (filter === 'all' || stOf(u) === filter) && (!query || u.username.includes(query) || (u.note || '').toLowerCase().includes(query)));
  if (!list.length) { $('ulist').className = 'empty'; $('ulist').textContent = users.length ? 'کاربری با این فیلتر پیدا نشد.' : 'هنوز کاربری نساخته‌ای. از فرم بالا اولین کاربر را بساز.'; return; }
  $('ulist').className = '';
  $('ulist').innerHTML = list.map((u) => {
    const st = stOf(u), left = Math.max(0, u.expires_at - nowSec());
    const tp = u.duration_sec ? Math.min(100, left / u.duration_sec * 100) : 0, pp = u.pack_limit ? Math.min(100, u.packs_used / u.pack_limit * 100) : 100;
    return `<div class="ucard" data-id="${u.id}"><div class="h"><span class="av">${esc(u.username[0])}</span><b>${esc(u.username)}</b><span class="badge b-${st}">${STATUS_FA[st]}</span>${u.password_reset_required ? '<span class="badge b-waiting_keys">نیازمند بازنشانی رمز</span>' : ''}${u.note ? `<span class="mut">${esc(u.note)}</span>` : ''}</div>
      <div class="g"><div><div class="k"><span>زمان</span><span>${fmtRemaining(left)}</span></div><div class="bar ${left <= 0 ? 'bad' : tp < 15 ? 'warn' : ''}"><i style="width:${tp}%"></i></div><div class="mut">تا ${fmtDate(u.expires_at)} · طول اشتراک ${fmtDur(u.duration_sec)}</div></div>
      <div><div class="k"><span>پک‌ها</span><span>${fa(u.packs_used)} از ${fa(u.pack_limit)}${u.in_progress ? ` (+${fa(u.in_progress)} در حال انجام)` : ''}</span></div><div class="bar ${pp >= 100 ? 'bad' : pp >= 80 ? 'warn' : ''}"><i style="width:${pp}%"></i></div><div class="mut">آخرین ورود: ${fmtDate(u.last_login)} · آخرین ساخت: ${fmtDate(u.last_used)}</div></div></div>
      <div class="acts"><button class="sm" data-a="renew" data-id="${u.id}">🔄 تمدید (${fmtDur(u.duration_sec)} + صفر کردن مصرف)</button><button class="sec sm" data-a="edit" data-id="${u.id}">✏️ ویرایش</button><button class="sec sm" data-a="toggle" data-id="${u.id}">${u.enabled ? '⏸ غیرفعال' : '▶️ فعال'}</button><button class="bad sm" data-a="del" data-id="${u.id}">حذف</button></div></div>`;
  }).join('');
}
$('filters').addEventListener('click', (e) => { const b = e.target.closest('.pill'); if (b) { filter = b.dataset.f; renderUsers(); } });
$('u_search').addEventListener('input', (e) => { query = e.target.value.trim().toLowerCase(); renderUsers(); });
setInterval(() => { if (!$('panel').hidden && !$('t_users').hidden && !$('modalRoot').innerHTML) renderUsers(); }, 30000);

$('u_gen').onclick = () => { $('u_pass').value = randPass(); };
function credsModal(username, password, title = 'کاربر ساخته شد ✓') {
  const url = location.origin + '/';
  const text = `آدرس: ${url}\nنام کاربری: ${username}\nرمز: ${password}`;
  modal(`<h2>${esc(title)}</h2><p class="sub">این رمز فقط همین یک بار نمایش داده می‌شود؛ همین حالا برای کاربر بفرست.</p><div class="cred" style="margin-top:12px">${esc(text).replace(/\n/g, '<br>')}</div>
    <div class="acts"><button id="cpy">کپی اطلاعات</button><button class="sec" id="cls">بستن</button></div>`, (el, close) => { el.querySelector('#cpy').onclick = () => copyText(text); el.querySelector('#cls').onclick = close; });
}
$('u_add').onclick = async () => {
  const dur = Number($('u_dur').value) * Number($('u_unit').value);
  const r = await api('users', 'POST', { username: $('u_name').value, password: $('u_pass').value, duration_sec: dur, pack_limit: Number($('u_limit').value), note: $('u_note').value });
  $('u_msg').textContent = r.ok ? '' : (r.error || 'خطا');
  if (!r.ok) return;
  $('u_name').value = ''; $('u_pass').value = ''; $('u_note').value = '';
  credsModal(r.username, r.password); loadUsers();
};

$('ulist').addEventListener('click', async (e) => {
  const b = e.target.closest('button'); if (!b) return;
  const id = b.dataset.id, u = users.find((x) => x.id === id); if (!u) return;
  if (b.dataset.a === 'renew') { const r = await api(`users/${id}/renew`, 'POST'); toast(r.ok ? 'تمدید شد ✓' : (r.error || 'تمدید انجام نشد')); if (r.ok) loadUsers(); }
  if (b.dataset.a === 'toggle') { const r = await api('users/' + id, 'PUT', { enabled: !u.enabled }); toast(r.ok ? (u.enabled ? 'غیرفعال شد' : 'فعال شد') : (r.error || 'تغییر وضعیت انجام نشد')); if (r.ok) loadUsers(); }
  if (b.dataset.a === 'del') { if (confirm(`کاربر «${u.username}» و همه‌ی کارهایش حذف شود؟`)) { const r = await api('users/' + id, 'DELETE'); toast(r.ok ? 'حذف شد' : (r.error || 'حذف انجام نشد')); if (r.ok) loadUsers(); } }
  if (b.dataset.a === 'edit') editModal(u);
});

function editModal(u0) {
  let u = u0, remDirty = false;
  const close = modal(`<h2>ویرایش «${esc(u.username)}»</h2>
    <div class="row"><div><label>تعداد پک مجاز</label><input id="e_limit" type="number" min="0" value="${u.pack_limit}"></div><div><label>پک‌های مصرف‌شده</label><input id="e_used" type="number" min="0" value="${u.packs_used}"></div></div>
    <label>زمان باقی‌مانده (روز؛ عدد اعشاری هم می‌شود) — <span id="e_leftTxt"></span></label><input id="e_left" type="number" step="0.1" min="0">
    <div class="quick" id="e_quick"><button class="sec sm" data-s="-2592000">−۳۰ روز</button><button class="sec sm" data-s="-604800">−۷ روز</button><button class="sec sm" data-s="-86400">−۱ روز</button><button class="sec sm" data-s="-3600">−۱ ساعت</button><button class="sec sm" data-s="3600">+۱ ساعت</button><button class="sec sm" data-s="86400">+۱ روز</button><button class="sec sm" data-s="604800">+۷ روز</button><button class="sec sm" data-s="2592000">+۳۰ روز</button></div>
    <label>طول اشتراک برای «تمدید» (روز)</label><input id="e_dur" type="number" step="0.1" min="0.05" value="${Math.round(u.duration_sec / DAY * 100) / 100}">
    <label>رمز جدید (خالی = بدون تغییر)</label><div class="pw"><input id="e_pass" type="text" dir="ltr" placeholder="بدون تغییر"><button type="button" class="sec sm" id="e_gen">ساخت رمز</button></div>
    <label>یادداشت</label><input id="e_note" type="text" value="${esc(u.note)}">
    <div class="acts"><button id="e_save">ذخیره</button><button class="sec" id="e_close">بستن</button><span id="e_msg" class="mut"></span></div>`, (el, close) => {
    const left = () => Math.max(0, u.expires_at - nowSec());
    const sync = () => { el.querySelector('#e_leftTxt').textContent = fmtRemaining(left()); if (!remDirty) el.querySelector('#e_left').value = Math.round(left() / DAY * 100) / 100; };
    sync();
    el.querySelector('#e_left').oninput = () => { remDirty = true; };
    el.querySelector('#e_gen').onclick = () => { el.querySelector('#e_pass').value = randPass(); };
    el.querySelector('#e_close').onclick = () => { close(); loadUsers(); };
    el.querySelector('#e_quick').onclick = async (e) => {
      const b = e.target.closest('button'); if (!b) return;
      const r = await api('users/' + u.id, 'PUT', { add_seconds: Number(b.dataset.s) });
      if (r.ok) { u = r.user; remDirty = false; sync(); toast('زمان تغییر کرد ✓'); } else toast(r.error || 'تغییر زمان انجام نشد');
    };
    el.querySelector('#e_save').onclick = async () => {
      const body = { pack_limit: Number(el.querySelector('#e_limit').value), packs_used: Number(el.querySelector('#e_used').value), duration_sec: Math.round(Number(el.querySelector('#e_dur').value) * DAY), note: el.querySelector('#e_note').value };
      if (remDirty) body.set_remaining_sec = Math.round(Number(el.querySelector('#e_left').value) * DAY);
      const np = el.querySelector('#e_pass').value.trim(); if (np) body.password = np;
      const r = await api('users/' + u.id, 'PUT', body);
      if (!r.ok) { el.querySelector('#e_msg').textContent = r.error || 'خطا'; return; }
      close(); loadUsers();
      if (r.password) credsModal(u.username, r.password, 'رمز جدید ثبت شد ✓'); else toast('ذخیره شد ✓');
    };
  });
}

// ---------- API connections ----------
const PROVIDER_LABEL = {
  openai: 'OpenAI',
  'openai-compatible': 'OpenAI Compatible',
  anthropic: 'Anthropic / Claude',
  gemini: 'Google Gemini',
};
let apiKeys = [], keyRevealVersion = 0;
async function loadKeys() {
  const r = await api('keys'); if (!r.ok) return;
  apiKeys = r.keys || [];
  keyRevealVersion = Number(r.key_reveal_version || 0);
  if (!apiKeys.length) { $('keys').className = 'empty'; $('keys').textContent = 'هنوز اتصال API ثبت نشده است. از فرم بالا اولین اتصال را اضافه کن.'; return; }
  $('keys').className = '';
  $('keys').innerHTML = apiKeys.map((k) => {
    const cool = k.cooldown_until > r.now ? `Cooldown: ${Math.ceil((k.cooldown_until - r.now) / 60)} دقیقه` : '';
    const url = [k.base_url, k.endpoint_path].filter(Boolean).join('');
    const timeout = Math.round(Number(k.timeout_ms || 120000) / 1000);
    return `<div class="ucard" data-id="${esc(k.id)}">
      <div class="h"><b>${esc(k.label)}</b><span class="badge ${k.enabled ? 'b-active' : 'b-disabled'}">${k.enabled ? 'فعال' : 'خاموش'}</span>${cool ? `<span class="badge b-waiting_keys">${esc(cool)}</span>` : ''}<span class="mut" dir="ltr">${esc(PROVIDER_LABEL[k.provider] || k.provider)} · ${esc(k.model)} · …${esc(k.key_tail)}</span></div>
      <div class="mut" style="margin-top:7px;direction:ltr;text-align:left;overflow-wrap:anywhere">${esc(url || 'آدرس پیش‌فرض سرویس')}</div>
      <div class="mut" style="margin-top:6px">اولویت ${fa(k.priority)} · Timeout ${fa(timeout)} ثانیه · تلاش مجدد ${fa(k.retry_count ?? 1)} · ${k.json_mode ? 'JSON Mode روشن' : 'JSON Mode خاموش'}</div>
      <div class="mut" style="margin-top:4px">موفق: ${fa(k.ok)} · ناموفق: ${fa(k.fail)}${k.last_used ? ` · آخرین استفاده: ${fmtDate(k.last_used)}` : ''}</div>${k.last_error ? `<div class="err">${esc(k.last_error)}</div>` : ''}
      <div class="acts"><button class="sec sm" data-a="reveal" data-id="${esc(k.id)}" aria-label="نمایش کلید کامل API">👁 نمایش کلید</button><button class="sec sm" data-a="test" data-id="${esc(k.id)}">تست اتصال</button><button class="sec sm" data-a="edit" data-id="${esc(k.id)}">ویرایش تنظیمات</button><button class="sec sm" data-a="toggle" data-id="${esc(k.id)}" data-en="${k.enabled ? '1' : '0'}">${k.enabled ? 'غیرفعال‌کردن' : 'فعال‌کردن'}</button><button class="bad sm" data-a="del" data-id="${esc(k.id)}">حذف</button></div></div>`;
  }).join('');
}
function keyFormValues(root) {
  return {
    label: root.querySelector('#x_label').value.trim(),
    provider: root.querySelector('#x_provider').value,
    model: root.querySelector('#x_model').value.trim(),
    base_url: root.querySelector('#x_base').value.trim(),
    endpoint_path: root.querySelector('#x_path').value.trim(),
    key: root.querySelector('#x_key').value,
    priority: Number(root.querySelector('#x_prio').value),
    timeout_ms: Number(root.querySelector('#x_timeout').value) * 1000,
    retry_count: Number(root.querySelector('#x_retry').value),
    json_mode: root.querySelector('#x_jsonmode').checked,
  };
}
function keyEditor(k = null) {
  const editing = !!k;
  const form = (id, value, type = 'text', dir = '') => `<input id="${id}" type="${type}" value="${esc(value ?? '')}" ${dir ? `dir="${dir}"` : ''}>`;
  const close = modal(`<h2>${editing ? 'ویرایش اتصال API' : 'افزودن اتصال API'}</h2>
    <div class="row"><div><label>نام اتصال</label>${form('x_label', k?.label || '')}</div><div><label>نوع سرویس</label><select id="x_provider"><option value="openai">OpenAI</option><option value="openai-compatible">OpenAI Compatible</option><option value="anthropic">Anthropic / Claude</option><option value="gemini">Google Gemini</option></select></div></div>
    <div class="row"><div><label>شناسه مدل</label>${form('x_model', k?.model || '', 'text', 'ltr')}</div><div><label>Base URL</label>${form('x_base', k?.base_url || '', 'url', 'ltr')}</div></div>
    <label>مسیر درخواست API (خالی = پیش‌فرض)</label>${form('x_path', k?.endpoint_path || '', 'text', 'ltr')}
    <label>API Key ${editing ? '(خالی = کلید فعلی حفظ شود)' : ''}</label>${form('x_key', '', 'password', 'ltr')}
    <div class="row3"><div><label>اولویت</label>${form('x_prio', k?.priority ?? 10, 'number')}</div><div><label>Timeout (ثانیه)</label>${form('x_timeout', Math.round((k?.timeout_ms || 120000) / 1000), 'number')}</div><div><label>تلاش مجدد</label>${form('x_retry', k?.retry_count ?? 1, 'number')}</div></div>
    <label class="option-card" for="x_jsonmode" style="margin-top:10px"><span class="option-symbol">{ }</span><span><b>JSON Mode</b><small>برای سازگاری بیشتر با APIهای سفارشی قابل خاموش‌کردن است</small></span><span class="switch"><input id="x_jsonmode" type="checkbox" ${k?.json_mode === 0 ? '' : 'checked'}><i></i></span></label>
    <p class="sub" style="margin-top:10px">برای OpenAI Compatible، سرویس باید از قالب Chat Completions سازگار با OpenAI پشتیبانی کند. آدرس‌ها فقط HTTPS عمومی پذیرفته می‌شوند.</p>
    <div class="acts"><button id="x_save">${editing ? 'ذخیره تغییرات' : 'افزودن اتصال'}</button><button class="sec" id="x_cancel">انصراف</button><span id="x_msg" class="mut"></span></div>`, (el, done) => {
      if (k) el.querySelector('#x_provider').value = k.provider;
      el.querySelector('#x_cancel').onclick = done;
      el.querySelector('#x_save').onclick = async () => {
        const b = keyFormValues(el);
        if (!b.key.trim()) delete b.key;
        if (!b.model || !b.provider || (!editing && !b.key)) { el.querySelector('#x_msg').textContent = 'نوع سرویس، مدل و کلید API را وارد کن.'; return; }
        const btn = el.querySelector('#x_save'); btn.disabled = true; el.querySelector('#x_msg').textContent = 'در حال ذخیره…';
        const r = editing ? await api('keys/' + k.id, 'PUT', b) : await api('keys', 'POST', b);
        if (!r.ok) { el.querySelector('#x_msg').textContent = r.error || 'ذخیره ناموفق بود.'; btn.disabled = false; return; }
        done(); toast(editing ? 'تنظیمات اتصال ذخیره شد ✓' : 'اتصال API اضافه شد ✓'); loadKeys();
      };
    });
}
function revealKey(k) {
  modal(`<h2>نمایش کلید API</h2><p class="sub">${esc(k.label)} — برای نمایش کلید کامل، رمز مدیریت را وارد کن.</p>
    <label for="revealPassword">رمز مدیریت</label><input id="revealPassword" type="password" autocomplete="current-password" dir="ltr">
    <div id="revealResult" hidden><label for="revealedKey">کلید کامل (نمایش ۳۰ ثانیه)</label><input id="revealedKey" type="text" readonly dir="ltr" autocomplete="off" spellcheck="false"></div>
    <div class="acts"><button id="revealSubmit">نمایش</button><button class="sec" id="revealCopy" hidden>کپی کلید</button><button class="sec" id="revealClose">بستن / مخفی‌کردن</button></div><p id="revealMsg" class="mut" role="status"></p>`, (el, done) => {
    const pw = el.querySelector('#revealPassword'), field = el.querySelector('#revealedKey'), submit = el.querySelector('#revealSubmit'), copy = el.querySelector('#revealCopy'), msg = el.querySelector('#revealMsg');
    let timer, closed = false;
    const clear = () => { closed = true; clearTimeout(timer); pw.value = ''; field.value = ''; document.removeEventListener('visibilitychange', onVisibility); window.removeEventListener('pagehide', clear); };
    const close = () => { clear(); if (el.isConnected) done(); };
    const onVisibility = () => { if (document.hidden) close(); };
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('pagehide', clear, { once: true });
    el.addEventListener('mousedown', (e) => { if (e.target === el) clear(); });
    el.querySelector('#revealClose').onclick = close;
    copy.onclick = () => { if (field.value) copyText(field.value); };
    submit.onclick = async () => {
      if (!pw.value) { msg.textContent = 'رمز مدیریت را وارد کن.'; return; }
      if (keyRevealVersion !== 3) { pw.value = ''; msg.textContent = 'نسخه Worker با پنل هماهنگ نیست. کل پروژه V3 را روی همان Worker منتشر و صفحه را تازه‌سازی کن.'; return; }
      submit.disabled = true;
      const pending = api('keys/reveal', 'POST', { id: k.id, password: pw.value });
      pw.value = '';
      const r = await pending;
      if (closed || !el.isConnected) { clear(); return; }
      if (!r.ok || typeof r.key !== 'string') { msg.textContent = r.status === 404 && r.code !== 'key_not_found' ? 'مسیر نمایش کلید روی Worker فعال نیست (404). نسخه V3 را کامل منتشر و صفحه را تازه‌سازی کن.' : (r.error || `نمایش کلید ناموفق بود (${r.status}).`); submit.disabled = false; return; }
      field.value = r.key; r.key = ''; pw.disabled = true; submit.hidden = true; copy.hidden = false;
      el.querySelector('#revealResult').hidden = false; msg.textContent = 'کلید پس از ۳۰ ثانیه مخفی می‌شود؛ محتوای کپی‌شده در کلیپ‌بورد باقی می‌ماند.';
      timer = setTimeout(close, 30000);
    };
    pw.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !submit.disabled) submit.click(); if (e.key === 'Escape') close(); });
    el.addEventListener('keydown', (e) => { if (e.key === 'Escape') close(); });
    pw.focus();
  });
}
$('keys').addEventListener('click', async (e) => {
  const b = e.target.closest('button'); if (!b) return;
  const id = b.dataset.id, a = b.dataset.a, k = apiKeys.find((x) => x.id === id); if (!k) return;
  if (a === 'reveal') { revealKey(k); return; }
  if (a === 'edit') { keyEditor(k); return; }
  if (a === 'test') {
    b.disabled = true; b.textContent = 'در حال تست…';
    const r = await api(`keys/${id}/test`, 'POST');
    toast(r.ok ? 'اتصال موفق بود ✓' : 'تست ناموفق: ' + (r.error || 'خطای نامشخص'));
    loadKeys(); return;
  }
  if (a === 'toggle') {
    const r = await api('keys/' + id, 'PUT', { enabled: k.enabled !== true });
    toast(r.ok ? (k.enabled ? 'اتصال غیرفعال شد' : 'اتصال فعال شد ✓') : (r.error || 'تغییر وضعیت انجام نشد'));
    loadKeys(); return;
  }
  if (a === 'del' && confirm(`اتصال «${k.label}» حذف شود؟`)) {
    const r = await api('keys/' + id, 'DELETE');
    toast(r.ok ? 'اتصال حذف شد' : (r.error || 'حذف انجام نشد')); loadKeys();
  }
});
$('addBtn').onclick = async () => {
  const b = {
    label: $('k_label').value.trim(), provider: $('k_provider').value,
    model: $('k_model').value.trim(), base_url: $('k_base').value.trim(),
    endpoint_path: $('k_path').value.trim(), key: $('k_key').value,
    priority: Number($('k_prio').value), timeout_ms: Number($('k_timeout').value) * 1000,
    retry_count: Number($('k_retry').value), json_mode: $('k_jsonmode').checked,
  };
  $('addBtn').disabled = true; $('amsg').textContent = 'در حال ذخیره…';
  const r = await api('keys', 'POST', b);
  $('amsg').textContent = r.ok ? 'اتصال اضافه شد ✓' : (r.error || 'خطا');
  if (r.ok) { for (const id of ['k_label','k_model','k_base','k_path','k_key']) $(id).value = ''; $('k_prio').value = '10'; $('k_timeout').value = '120'; $('k_retry').value = '1'; $('k_jsonmode').checked = true; loadKeys(); }
  $('addBtn').disabled = false;
};

// ---------- settings ----------
async function loadSettings() {
  const r = await api('settings'); if (!r.ok) return;
  $('maxday').value = r.max_jobs_per_day; $('s_tgid').value = r.telegram_id || ''; $('s_tglink').value = r.telegram_link || '';
  $('s_training').value = r.training_url || '';
  const packBotMessages = {
    connected: `ربات متصل: @${r.telegram_pack_bot_username || 'نامشخص'} ✓`,
    not_configured: 'هنوز توکن ربات ثبت نشده است.',
    enc_key_missing: 'Secret با نام ENC_KEY در تنظیمات Worker ثبت نشده است.',
    enc_key_mismatch: 'توکن ذخیره‌شده با ENC_KEY فعلی رمزگشایی نمی‌شود؛ ENC_KEY صحیح را تنظیم کن یا توکن ربات را دوباره ذخیره کن.',
    token_invalid: 'توکن ذخیره‌شده معتبر نیست یا دیگر متعلق به یک ربات فعال نیست؛ توکن را دوباره ثبت کن.',
    token_format_invalid: 'توکن ذخیره‌شده قالب معتبر ندارد؛ توکن را دوباره از BotFather کپی و ذخیره کن.',
    username_invalid: 'نام کاربری ربات ذخیره نشده یا نامعتبر است؛ توکن را دوباره ذخیره کن.',
    telegram_network_error: 'ارتباط با تلگرام برقرار نشد؛ کمی بعد دوباره صفحه را تازه کن.',
    telegram_401_token_revoked: 'تلگرام این توکن را رد کرد (منسوخ یا ابطال‌شده)؛ از BotFather توکن جدید بگیر و ذخیره کن.',
    telegram_error: 'تلگرام خطا برگرداند؛ جزئیات را بررسی کن.',
    telegram_unreachable_or_token_invalid: 'اعتبارسنجی زنده تلگرام ناموفق بود؛ اتصال تلگرام و اعتبار توکن را بررسی کن.'
  };
  const det = r.telegram_pack_bot_detail;
  $('packBotStatus').textContent = (packBotMessages[r.telegram_pack_bot_status] || 'وضعیت ربات مشخص نیست؛ نسخه‌ی کد روی Cloudflare قدیمی است یا صفحه را تازه‌سازی کن.')
    + (det ? ` [${det.error_code || '-'}: ${det.description || ''}]` : '')
    + ` — نسخه‌ی کد: ${r.build_id || 'قدیمی (BUILD_ID ندارد)'}`;
  $('s_localProcessingMode').checked = r.local_processing_mode === true;
  $('localModeMsg').textContent = r.local_processing_mode ? 'حالت پردازش محلی فعال است ✓' : 'حالت فعلی پروژه فعال است.';
}
$('saveTg').onclick = async () => {
  const r = await api('settings', 'POST', { telegram_id: $('s_tgid').value, telegram_link: $('s_tglink').value });
  $('tgmsg').textContent = r.ok ? 'ذخیره شد ✓' : (r.error || 'خطا'); if (r.ok) loadSettings();
};

$('savePackBot').onclick = async () => {
  const token = $('s_packBotToken').value.trim();
  if (!token) { $('packBotMsg').textContent = 'توکن را وارد کن.'; return; }
  $('savePackBot').disabled = true; $('packBotMsg').textContent = 'در حال اعتبارسنجی…';
  try {
    const r = await api('settings', 'POST', { telegram_pack_bot_token: token });
    $('packBotMsg').textContent = r.ok ? 'ربات با موفقیت ذخیره شد ✓' : ((r.error || 'ذخیره ناموفق بود') + (r.reason ? ` [کد: ${r.reason}]` : ''));
    if (r.ok) { $('s_packBotToken').value = ''; await loadSettings(); }
  } catch { $('packBotMsg').textContent = 'ارتباط با سرور برقرار نشد.'; }
  finally { $('savePackBot').disabled = false; }
};

$('saveTraining').onclick = async () => {
  const value = $('s_training').value.trim();
  const r = await api('settings', 'POST', { training_url: value });
  $('trainingMsg').textContent = r.ok ? 'لینک آموزش ذخیره شد ✓' : (r.error || 'خطا');
  if (r.ok) loadSettings();
};
$('saveSet').onclick = async () => { const r = await api('settings', 'POST', { max_jobs_per_day: Number($('maxday').value) }); $('setmsg').textContent = r.ok ? 'ذخیره شد ✓' : (r.error || 'خطا'); };
$('s_localProcessingMode').addEventListener('change', async (e) => {
  const control = e.currentTarget, wanted = control.checked;
  control.disabled = true;
  $('localModeMsg').textContent = 'در حال ذخیره تنظیمات…';
  const r = await api('settings', 'POST', { local_processing_mode: wanted });
  if (!r.ok) {
    control.checked = !wanted;
    $('localModeMsg').textContent = r.error || 'ذخیره تنظیمات ناموفق بود؛ وضعیت قبلی حفظ شد.';
  } else {
    control.checked = r.local_processing_mode === true;
    $('localModeMsg').textContent = control.checked ? 'حالت پردازش محلی فعال شد ✓' : 'حالت فعلی پروژه فعال شد ✓';
  }
  control.disabled = false;
});
$('logout').onclick = async () => { await api('logout', 'POST'); location.reload(); };

// ---------- login ----------
$('loginForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const r = await api('login', 'POST', { password: $('pw').value });
  if (r.ok) { showPanel(); loadUsers(); } else $('lmsg').textContent = r.status === 429 ? 'تلاش‌های زیاد؛ ۱۵ دقیقه بعد دوباره امتحان کن' : r.status === 500 ? (r.error || 'خطای سرور') : r.status === 0 ? (r.error || 'ارتباط با سرور برقرار نشد') : 'رمز اشتباه است';
});
(async () => { const r = await api('settings'); if (r.ok) { showPanel(); loadUsers(); } else showLogin(); })();
