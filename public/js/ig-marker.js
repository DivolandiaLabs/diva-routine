// Marcador «Diva Routine» para el navegador: importar una colección de Instagram sin conectar
// tu cuenta en la app. Las colecciones de Guardados son privadas: solo las ve su dueño con la
// sesión iniciada. El marcador se pulsa en instagram.com, con la colección abierta: lee la
// colección con tu propia sesión del navegador (como la web de Instagram) y copia un texto
// «DIVA-ROUTINE-IG:…» con sus posts y el enlace directo de cada video. Ese texto se pega en
// Importar. La app nunca ve tu sesión: solo los enlaces de los videos, que caducan a los días.
import { tr } from './i18n.js';

export const BUNDLE_PREFIX = 'DIVA-ROUTINE-IG:';
export const isBundle = (s) => String(s || '').startsWith(BUNDLE_PREFIX);

/**
 * Lo que corre en instagram.com. Sin nada de fuera (se convierte en texto): todo lo que necesita
 * llega en `T` (los textos ya traducidos). Sin innerHTML: Instagram puede no permitirlo.
 */
function marker(T) {
  const PREFIX = 'DIVA-ROUTINE-IG:';
  const old = document.getElementById('diva-routine-marker');
  if (old) old.remove();
  const box = document.createElement('div');
  box.id = 'diva-routine-marker';
  box.style.cssText = 'position:fixed;top:16px;right:16px;z-index:2147483647;max-width:340px;padding:16px 18px;border-radius:14px;background:#221d1a;color:#f5eee8;font:14px/1.45 system-ui,sans-serif;box-shadow:0 12px 40px rgba(0,0,0,.45)';
  const title = document.createElement('b');
  title.textContent = 'Diva Routine';
  title.style.cssText = 'display:block;margin-bottom:6px;color:#f08a6c';
  const text = document.createElement('div');
  const row = document.createElement('div');
  row.style.cssText = 'display:flex;gap:8px;margin-top:12px;flex-wrap:wrap';
  const button = (label, primary) => {
    const b = document.createElement('button');
    b.textContent = label;
    b.style.cssText = `padding:8px 14px;border-radius:10px;border:1px solid #6d5f57;font:inherit;cursor:pointer;${primary ? 'background:#e0735a;color:#fff;border-color:#e0735a;font-weight:600' : 'background:transparent;color:#f5eee8'}`;
    return b;
  };
  const close = button(T.close);
  close.onclick = () => box.remove();
  box.append(title, text, row);
  document.body.appendChild(box);
  const say = (msg) => {
    text.textContent = msg;
  };

  const m = location.pathname.match(/^\/[^/]+\/saved(?:\/([^/]+))?(?:\/(\d+))?/);
  if (location.hostname.indexOf('instagram.com') < 0 || !m) {
    say(T.notHere);
    row.append(close);
    return;
  }
  const all = !m[2] || m[1] === 'all-posts';
  const id = all ? 'ALL_MEDIA_AUTO_COLLECTION' : m[2];
  let name = all ? T.allSaved : m[1];
  try {
    name = decodeURIComponent(name);
  } catch (e) {
    /* tal cual */
  }
  name = name.replace(/[-_]+/g, ' ');
  const base = all ? '/api/v1/feed/saved/posts/' : `/api/v1/feed/collection/${id}/posts/`;
  const best = (list) => (list || []).slice().sort((a, b) => b.width * b.height - a.width * a.height)[0] || null;
  const thumbOf = (x) => {
    const c = ((x && x.image_versions2 && x.image_versions2.candidates) || []).slice().sort((a, b) => a.width - b.width);
    const t = c.find((i) => i.width >= 320) || c[c.length - 1];
    return t ? t.url : null;
  };
  const titleOf = (x) => {
    const line = String((x.caption && x.caption.text) || '').split('\n')
      .map((s) => s.replace(/[#@][\p{L}\p{N}_.]+/gu, '').replace(/\s+/g, ' ').trim())
      .find((s) => /[\p{L}\p{N}]/u.test(s));
    if (line) return line.slice(0, 80);
    return x.user && x.user.username ? '@' + x.user.username : 'Instagram ' + x.code;
  };
  const one = (x) => {
    const v = best(x.video_versions);
    const i = best(x.image_versions2 && x.image_versions2.candidates);
    return v ? { media: v.url, kind: 'video' } : i ? { media: i.url, kind: 'image' } : { media: null, kind: null };
  };
  const items = [];
  const add = (x) => {
    const url = `https://www.instagram.com/${x.product_type === 'clips' ? 'reel' : 'p'}/${x.code}/`;
    const pk = String(x.pk || x.id).split('_')[0];
    const t = titleOf(x);
    const kids = x.media_type === 8 && Array.isArray(x.carousel_media) ? x.carousel_media : null;
    if (!kids || !kids.length) {
      items.push(Object.assign({ url, title: t, pk, index: null, thumb: thumbOf(x) }, one(x)));
      return;
    }
    let idx = kids.map((k, n) => (k.media_type === 2 ? n : -1)).filter((n) => n >= 0);
    if (!idx.length) idx = kids.map((k, n) => n);
    idx.forEach((n, j) => items.push(Object.assign({
      url, title: idx.length > 1 ? `${t} (${j + 1}/${idx.length})` : t, pk, index: n, thumb: thumbOf(kids[n]) || thumbOf(x),
    }, one(kids[n]))));
  };

  (async () => {
    let maxId = '';
    let posts = 0;
    for (let page = 0; page < 60; page++) {
      say(T.reading.replace('{}', posts));
      let res;
      try {
        res = await fetch(`${base}?max_id=${encodeURIComponent(maxId)}`, {
          credentials: 'include',
          headers: { 'X-IG-App-ID': '936619743392459', 'X-Requested-With': 'XMLHttpRequest', Accept: '*/*' },
        });
      } catch (e) {
        say(T.failed + ' ' + e.message);
        row.append(close);
        return;
      }
      let d = null;
      try {
        d = await res.json();
      } catch (e) {
        /* no es JSON: la página de iniciar sesión */
      }
      if (!res.ok || !d || d.status === 'fail') {
        say(res.status === 429 ? T.slowDown : res.status === 401 || res.status === 403 || !d || d.require_login ? T.login : `${T.failed} (${res.status})`);
        row.append(close);
        return;
      }
      for (const it of d.items || []) {
        const x = it.media || it;
        if (x && x.code) {
          add(x);
          posts++;
        }
      }
      if (!d.more_available || !d.next_max_id) break;
      maxId = String(d.next_max_id);
      await new Promise((r) => setTimeout(r, 800));
    }
    if (!items.length) {
      say(T.empty);
      row.append(close);
      return;
    }
    // De la más antigua a la más reciente, como al importar con la cuenta conectada.
    const groups = [];
    const byPk = {};
    for (const e of items) {
      if (!byPk[e.pk]) groups.push((byPk[e.pk] = []));
      byPk[e.pk].push(e);
    }
    const payload = { v: 1, id, name, items: groups.reverse().flat(), at: new Date().toISOString() };
    const bytes = new TextEncoder().encode(JSON.stringify(payload));
    let bin = '';
    for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    const token = PREFIX + btoa(bin);
    say(T.ready.replace('{}', posts).replace('{}', name));
    const copy = button(T.copy, true);
    copy.onclick = async () => {
      let ok = false;
      try {
        await navigator.clipboard.writeText(token);
        ok = true;
      } catch (e) {
        const ta = document.createElement('textarea');
        ta.value = token;
        ta.style.cssText = 'position:fixed;opacity:0';
        document.body.appendChild(ta);
        ta.select();
        try {
          ok = document.execCommand('copy');
        } catch (e2) {
          ok = false;
        }
        ta.remove();
      }
      say(ok ? T.copied : T.copyFailed);
    };
    row.append(copy, close);
  })();
}

/** El enlace del marcador, con los textos en tu idioma. */
export function markerHref() {
  const T = {
    close: tr('Cerrar'),
    notHere: tr('Abre en instagram.com una colección de tus Guardados (instagram.com/tu_usuario/saved/…) y vuelve a pulsar el marcador.'),
    allSaved: tr('Todas las publicaciones guardadas'),
    reading: tr('Leyendo la colección… {} publicaciones'),
    failed: tr('Instagram no ha respondido.'),
    slowDown: tr('Instagram está limitando las peticiones. Espera unos minutos y vuelve a pulsar el marcador.'),
    login: tr('Inicia sesión en instagram.com en este navegador y vuelve a pulsar el marcador.'),
    empty: tr('Esta colección no tiene publicaciones.'),
    ready: tr('{} publicaciones de «{}» listas. Pulsa «Copiar» y pégalo en Importar de Diva Routine.'),
    copy: tr('Copiar'),
    copied: tr('Copiado. Ahora en Diva Routine: Importar → pega con Ctrl+V → Importar.'),
    copyFailed: tr('No se pudo copiar. Vuelve a pulsar «Copiar».'),
  };
  return 'javascript:' + encodeURIComponent(`(${marker.toString()})(${JSON.stringify(T)})`);
}
