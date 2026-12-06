export function cleanTelegramId(value) {
  const s = String(value ?? '')
    .replace(/[۰-۹]/g, c => String(c.charCodeAt(0) - 0x06f0))
    .replace(/[٠-٩]/g, c => String(c.charCodeAt(0) - 0x0660))
    .trim();
  return /^\d{5,15}$/.test(s) ? s : '';
}

export function parseTelegramPackName(value, botUsername) {
  const raw = String(value ?? '').trim();
  let name = raw;
  try {
    if (/^https?:\/\//i.test(raw)) {
      const u = new URL(raw);
      if (!['t.me', 'www.t.me', 'telegram.me', 'www.telegram.me'].includes(u.hostname.toLowerCase())) {
        return { ok: false, error: 'لینک پک باید از دامنه رسمی t.me باشد.' };
      }
      const m = /^\/addemoji\/([A-Za-z][A-Za-z0-9_]{0,63})\/?$/.exec(u.pathname);
      if (!m) return { ok: false, error: 'لینک باید شبیه https://t.me/addemoji/PackName باشد.' };
      name = m[1];
    } else if (/^tg:\/\//i.test(raw)) {
      const u = new URL(raw);
      name = u.searchParams.get('set') || '';
    } else {
      name = raw.replace(/^\/?addemoji\//i, '');
    }
  } catch {
    return { ok: false, error: 'لینک پک معتبر نیست.' };
  }
  name = name.replace(/[?#].*$/, '').trim();
  if (!/^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(name) || name.includes('__')) {
    return { ok: false, error: 'نام پک معتبر نیست؛ فقط حروف انگلیسی، عدد و _ مجاز است.' };
  }
  const suffix = '_by_' + String(botUsername || '');
  if (!/^[A-Za-z0-9_]{5,32}$/.test(String(botUsername || ''))) {
    return { ok: false, error: 'نام کاربری ربات معتبر نیست.' };
  }
  if (!name.toLowerCase().endsWith(suffix.toLowerCase())) name = name.replace(/_+$/, '') + suffix;
  if (name.length > 64) return { ok: false, error: 'نام پک پس از افزودن نام ربات بیش از ۶۴ نویسه می‌شود؛ نام کوتاه‌تری انتخاب کن.' };
  return { ok: true, name };
}

// Sanitise an uploaded TGS file name: keep the last path segment, drop control characters.
export function cleanUploadName(value) {
  return String(value ?? '').slice(0, 180).split(/[\\/]/).pop().replace(/[\u0000-\u001f]/g, '').trim();
}
