// Download a Telegram emoji pack. The bot token stays on the Worker; the browser
// receives only bounded TGS byte batches and builds the ZIP locally.
const BATCH = 8;
const MAX_AUTO_RETRY_WAIT = 60;
let wired = false;
const fa = (n) => String(n).replace(/\d/g, (d) => '۰۱۲۳۴۵۶۷۸۹'[d]);
const b64ToBytes = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function retrySeconds(response, attempt, file = null) {
  const value = Number(file?.retry_after ?? response?.j?.retry_after ?? 0);
  return Number.isFinite(value) && value > 0 ? Math.ceil(value) : Math.min(5 * (2 ** attempt), 30);
}

export function initEmojiDownload({ api, toast }) {
  const input = document.getElementById('dlLink'), btn = document.getElementById('dlBtn'), status = document.getElementById('dlStatus'), bar = document.getElementById('dlBar');
  if (!input || !btn || wired) return;
  wired = true;
  const say = (text, isErr = false) => { status.textContent = text; status.classList.toggle('err', isErr); };
  const run = async () => {
    const link = input.value.trim();
    if (!link) { say('لینک پک ایموجی را وارد کن.', true); input.focus(); return; }
    btn.disabled = true; bar.hidden = true; bar.firstElementChild.style.width = '0%';
    try {
      say('در حال دریافت اطلاعات پک…');
      const info = await api('/api/emoji-download/info', { method: 'POST', body: JSON.stringify({ link }) });
      if (!info.ok) {
        if (info.status === 429 || info.status === 503) {
          const sec = retrySeconds(info, 0);
          throw new Error(`تلگرام یا سرویس دانلود موقتاً محدود شده است؛ ${fa(sec)} ثانیه دیگر دوباره تلاش کن.`);
        }
        throw new Error(info.j?.error || 'دریافت اطلاعات پک ناموفق بود.');
      }
      const { name, total, items } = info.j || {};
      if (!Array.isArray(items) || items.length > 200) throw new Error('فهرست پک معتبر نیست یا تعداد فایل‌ها از سقف مجاز بیشتر است.');
      const todo = items.filter((x) => x?.ok === true && Number.isInteger(x.i) && x.i >= 0 && x.i < items.length).map((x) => x.i);
      if (!todo.length) throw new Error('این پک ایموجی انیمیشنی (TGS) ندارد؛ فقط پک‌های انیمیشنی قابل دانلود هستند.');

      const zip = new JSZip();
      let got = 0, failed = 0;
      bar.hidden = false;

      for (let k = 0; k < todo.length; k += BATCH) {
        const batch = todo.slice(k, k + BATCH);
        const resolved = new Map();
        let pending = batch.slice();

        // Retry only transient failures, and only for the affected indices. Permanent
        // bad/unsupported files are reported as failed without blocking healthy files.
        for (let attempt = 0; pending.length && attempt < 4; attempt++) {
          const r = await api('/api/emoji-download/files', {
            method: 'POST',
            body: JSON.stringify({ link, indices: pending }),
          });

          if (!r.ok) {
            if (r.status === 401 || r.status === 403) throw new Error(r.j?.error || 'دسترسی مجاز نیست.');
            if (r.status === 429 || r.status === 503) {
              const sec = retrySeconds(r, attempt);
              if (sec > MAX_AUTO_RETRY_WAIT) {
                throw new Error(`محدودیت تلگرام ${fa(sec)} ثانیه است؛ برای جلوگیری از دانلود ناقص، ZIP ساخته نشد. بعد از رفع محدودیت دوباره تلاش کن.`);
              }
              if (attempt === 3) throw new Error('ارتباط با تلگرام پس از چند تلاش برقرار نشد؛ دوباره تلاش کن.');
              say(`تلگرام موقتاً محدودیت گذاشته؛ ${fa(sec)} ثانیه صبر می‌کنیم…`);
              await sleep(sec * 1000 + 250);
              continue;
            }
            throw new Error(r.j?.error || 'دریافت فایل‌های پک ناموفق بود.');
          }

          const rows = Array.isArray(r.j?.files) ? r.j.files : [];
          const byIndex = new Map(rows.filter((f) => Number.isInteger(f?.i)).map((f) => [f.i, f]));
          const retry = [];
          let retryWait = 0;

          for (const i of pending) {
            const file = byIndex.get(i);
            if (!file) {
              resolved.set(i, { i, ok: false, error: 'پاسخ ناقص از سرور' });
            } else if (file.ok === true) {
              resolved.set(i, file);
            } else if (file.retryable === true) {
              retry.push(i);
              retryWait = Math.max(retryWait, retrySeconds(null, attempt, file));
            } else {
              resolved.set(i, file);
            }
          }

          pending = retry;
          if (pending.length) {
            if (retryWait > MAX_AUTO_RETRY_WAIT) {
              throw new Error(`تلگرام برای دریافت بعضی فایل‌ها ${fa(retryWait)} ثانیه محدودیت گذاشته؛ ZIP ناقص ساخته نشد. بعداً دوباره تلاش کن.`);
            }
            if (attempt === 3) throw new Error('بعضی فایل‌ها پس از چند تلاش دریافت نشدند؛ برای جلوگیری از ZIP ناقص، دانلود متوقف شد.');
            say(`دریافت موقتاً ناموفق بود؛ ${fa(retryWait)} ثانیه دیگر دوباره تلاش می‌کنیم…`);
            await sleep(retryWait * 1000 + 250);
          }
        }

        if (pending.length) throw new Error('دانلود بعضی فایل‌ها کامل نشد؛ ZIP ناقص ساخته نشد.');
        for (const i of batch) {
          const file = resolved.get(i);
          if (file?.ok === true && typeof file.data === 'string') {
            const bytes = b64ToBytes(file.data);
            if (bytes.length < 18 || bytes.length > 65536 || bytes[0] !== 0x1f || bytes[1] !== 0x8b) {
              failed++;
            } else {
              zip.file(`${String(i + 1).padStart(3, '0')}.tgs`, bytes);
              got++;
            }
          } else {
            failed++;
          }
        }
        bar.firstElementChild.style.width = Math.round(((got + failed) / todo.length) * 100) + '%';
        say(`در حال دانلود… ${fa(got + failed)} از ${fa(todo.length)}`);
      }

      if (!got) throw new Error('هیچ فایل سالمی دریافت نشد؛ کمی بعد دوباره تلاش کن.');
      say('دانلود فایل‌ها کامل شد؛ در حال آماده‌سازی ZIP…');
      // TGS files are already gzip-compressed; STORE avoids wasting CPU re-deflating them.
      const blob = await zip.generateAsync({ type: 'blob', compression: 'STORE' });
      const url = URL.createObjectURL(blob), a = document.createElement('a');
      a.href = url; a.download = `${name}.zip`; a.rel = 'noopener';
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 60000);
      say(`✓ ${fa(got)} ایموجی از ${fa(total)} دانلود شد${failed ? ` (${fa(failed)} فایل نامعتبر یا غیرقابل دریافت بود)` : ''}. فایل ZIP را می‌توانی مستقیم در ابزار بالا آپلود کنی.`);
      toast('دانلود پک انجام شد');
    } catch (e) { say(e?.message || 'دانلود ناموفق بود.', true); }
    finally { btn.disabled = false; }
  };
  btn.addEventListener('click', run);
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); run(); } });
}
