// Estado compartido de la app, utilidades y trabajos en segundo plano
// (descargas, extracción automática y manual de ejercicios, creación de rutinas).
import { api } from './api.js';
import { figureSVG } from './figure.js';
import { samplePoses, posesAt, detectPose, loadImage, videoDuration, capturePoster, frameBlob } from './pose.js';
import { analyze, segmentExercises, labelPose } from './analysis.js';
import { illustratePhases } from './illustrate.js';
import { tr } from './i18n.js';

export const state = { libraries: [], videos: [], exercises: [], routines: [], ytdlp: false, instagram: { connected: false }, collab: { ready: false, spaces: [] }, version: '' };

export async function refresh() {
  Object.assign(state, await api.state());
}

// Miniaturas orientativas de cada estilo.
const STYLE_IMG = { app: '/estilo-free.png', ink: '/estilo-ink.png', color: '/estilo-color.png', muscle: '/estilo-muscle.png', comic: '/estilo-comic.png', botanic: '/estilo-botanic.png', watercolor: '/estilo-watercolor.png', '3d': '/estilo-3d.png', neon: '/estilo-neon.png', atlas: '/estilo-atlas.png', cartoon: '/estilo-cartoon.png' };
export const CROWN = '<svg class="crown" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M3 8l4.5 4L12 5l4.5 7L21 8l-2 11H5z"/></svg>';

/** Recuadros para elegir el estilo de viñeta. */
export function styleTiles() {
  const a = state.ai;
  if (!a) return '';
  let folded = false;
  try {
    folded = localStorage.getItem('jr-styles-folded') === '1';
  } catch {
    /* sin almacenamiento */
  }
  return `<details class="style-pick" ${folded ? '' : 'open'}>
    <summary><h4>Selecciona el estilo de viñeta</h4></summary>
    <div class="style-grid">${a.styles.map((s) => `
      <button class="style-tile${s.id === a.style ? ' on' : ''}" data-ai-choice="style" value="${esc(s.id)}" aria-pressed="${s.id === a.style}">
        <span class="style-art"><img src="${esc(s.img || STYLE_IMG[s.id] || '')}" alt="">
          ${s.free ? '<i class="style-tag free">Free</i>' : `<i class="style-tag premium" title="Premium" aria-label="Premium">${CROWN}</i>`}</span>
        <span>${esc(s.label)}</span>
      </button>`).join('')}</div>
  </details>`;
}

// «toggle» no sube por el documento: se escucha en la captura.
document.addEventListener('toggle', (e) => {
  const key = e.target.matches?.('.style-pick') ? 'jr-styles-folded' : e.target.matches?.('.ai-box') ? 'jr-ai-folded' : null;
  if (!key) return;
  try {
    localStorage.setItem(key, e.target.open ? '0' : '1');
  } catch {
    /* solo esta vez */
  }
}, true);

export const foldedAi = () => {
  try {
    return localStorage.getItem('jr-ai-folded') === '1';
  } catch {
    return false;
  }
};

/** Selector del motor de IA: el de los dibujos (model) o el del cuadro de prompt (promptModel). */
export function modelPicker(field = 'model') {
  const a = state.ai;
  const list = field === 'promptModel' ? a?.models?.filter((m) => m.prompt !== false) : a?.models;
  if (!list?.length) return '';
  return `<label class="inline model-pick">Motor <select data-ai-choice="${field}">${list.map((m) => `<option value="${esc(m.id)}" ${m.id === a[field] ? 'selected' : ''}>${esc(tr(m.label))} · ${esc(tr(`${m.cost} crédito${m.cost === 1 ? '' : 's'}`))}</option>`).join('')}</select></label>`;
}

export async function chooseAi(select) {
  try {
    state.ai = await api.aiChoice({ [select.dataset.aiChoice]: select.value });
  } catch (e) {
    toast(e.message, 'error');
  }
}

/** La viñeta en JPEG sobre blanco: su fondo es transparente y la IA lo vería negro. */
async function flattened(file) {
  const img = await loadImage(`/media/${encodeURI(file)}`);
  const c = document.createElement('canvas');
  c.width = img.naturalWidth;
  c.height = img.naturalHeight;
  const g = c.getContext('2d');
  g.fillStyle = '#fff';
  g.fillRect(0, 0, c.width, c.height);
  g.drawImage(img, 0, 0);
  return c.toDataURL('image/jpeg', 0.92).split(',')[1];
}

/** Redibuja con IA las viñetas de un ejercicio, una a una. Siempre parte de la viñeta original. */
export async function improveDrawings(ex, onProgress = () => {}, targets = null) {
  const phases = (targets || ex.keyframes.map((_, i) => ({ ex, i }))).filter((p) => p.ex.keyframes[p.i]?.img);
  try {
    for (const [done, p] of phases.entries()) {
      const k = exerciseById(p.ex.id).keyframes[p.i];
      onProgress(done + 1, phases.length);
      upsert('exercises', await api.redrawPhase(p.ex.id, p.i, await flattened(k.origImg || k.img)));
    }
  } finally {
    emit('data');
  }
}

/** Con el estilo Free elegido: ventana para escoger estilo Premium y motor, con los créditos. */
function askModel(ex, n) {
  const field = ex.aiPrompt?.trim() ? 'promptModel' : 'model';
  const premium = state.ai.styles.filter((s) => !s.free);
  return new Promise((resolve) => {
    const dlg = document.createElement('dialog');
    dlg.className = 'ask';
    dlg.innerHTML = `<label class="inline model-pick">Estilo <select id="askStyle">${premium.map((s) => `<option value="${esc(s.id)}">${esc(s.label)}</option>`).join('')}</select></label>${modelPicker(field)}<p id="askAi"></p>
      <footer><button class="btn ghost" value="no">Cancelar</button><button class="btn primary" value="yes">Aceptar</button></footer>`;
    document.body.append(dlg);
    const draw = () => {
      const model = state.ai.models.find((m) => m.id === state.ai[field]);
      const spend = n * model.cost;
      const left = Math.max(0, state.ai.limit - state.ai.used) + (state.ai.extra || 0);
      const style = premium.find((s) => s.id === dlg.querySelector('#askStyle').value);
      dlg.querySelector('#askAi').textContent = tr(spend > left
        ? `Necesitas ${spend} créditos y te quedan ${left} en este periodo`
        : `¿Mejorar con IA ${n === 1 ? 'el dibujo' : `los ${n} dibujos`} de «${ex.title}» con el estilo «${style.label}» y el motor ${model.label}? Gastarás ${spend} de tus ${left} créditos. Las imágenes se envían al servicio de IA en la nube (el video no). Podrás volver a los originales.`);
      dlg.querySelector('[value="yes"]').disabled = spend > left;
    };
    const done = (ok) => {
      dlg.close();
      dlg.remove();
      resolve(ok);
    };
    dlg.addEventListener('change', async (e) => {
      if (e.target.dataset.aiChoice) await chooseAi(e.target);
      draw();
    });
    dlg.addEventListener('click', (e) => {
      if (e.target === dlg) return done(false);
      const b = e.target.closest('button');
      if (b?.value === 'yes') api.aiChoice({ style: dlg.querySelector('#askStyle').value }).then(() => done(true), (err) => (toast(err.message, 'error'), done(false)));
      else if (b) done(false);
    });
    dlg.addEventListener('cancel', (e) => {
      e.preventDefault();
      done(false);
    });
    draw();
    dlg.showModal();
  });
}

/** Mejora los dibujos con el estilo elegido, tras avisar de lo que gasta. Gasta créditos de verdad. */
export async function improveWithAi(ex, onProgress, targets = null) {
  const n = targets ? targets.length : ex.keyframes.filter((k) => k.img).length;
  const free = state.ai.styles.find((s) => s.id === state.ai.style)?.free ? state.ai.style : null;
  if (free) {
    if (!await askModel(ex, n)) return;
  } else {
    const model = state.ai.models.find((m) => m.id === (ex.aiPrompt?.trim() ? state.ai.promptModel : state.ai.model));
    const style = state.ai.styles.find((s) => s.id === state.ai.style);
    const spend = n * model.cost;
    const left = Math.max(0, state.ai.limit - state.ai.used) + (state.ai.extra || 0);
    if (spend > left) return toast(`Necesitas ${spend} créditos y te quedan ${left} en este periodo`, 'error');
    if (!await ask(`¿Mejorar con IA ${n === 1 ? 'el dibujo' : `los ${n} dibujos`} de «${ex.title}» con el estilo «${style.label}» y el motor ${model.label}? Gastarás ${spend} de tus ${left} créditos. Las imágenes se envían al servicio de IA en la nube (el video no). Podrás volver a los originales.`)) return;
  }
  try {
    await improveDrawings(ex, onProgress, targets);
    toast('Dibujos mejorados');
  } catch (err) {
    toast(err.message, 'error');
  }
  // Con Free elegido, el estilo de la ventana valía solo para esta vez.
  if (free) await api.aiChoice({ style: free }).catch(() => {});
  state.ai = await api.ai().catch(() => state.ai);
  emit('ai');
}

export async function restoreDrawings(id) {
  upsert('exercises', await api.restoreDrawings(id));
  emit('data');
}

/**
 * Se puede bajar el archivo: de su link (yt-dlp, o Instagram con tu cuenta conectada) o, si es
 * de una carpeta compartida, del Drive de quien lo añadió.
 */
export const canDownload = (v) => v.source.platform !== 'spotify' && (Boolean(v.source.drive) || v.source.platform === 'cloud' || Boolean(v.source.direct) || (Boolean(v.source.url) && (state.ytdlp || (v.source.platform === 'instagram' && state.instagram.connected))));

// ---------- compartido con otras personas ----------

/** El espacio compartido de una carpeta, rutina o dibujo (type: folder|routine|drawing), si lo está. */
export const spaceFor = (type, id) => (state.collab?.spaces || []).find((s) => s.type === type && s.rootId === id) || null;
/** La carpeta compartida en la que está (o que es) esta carpeta. */
export function sharedFolderOf(libraryId) {
  for (let l = libraryById(libraryId), n = 0; l && !l.root && n < 100; l = libraryById(l.parentId), n++) {
    const sp = spaceFor('folder', l.id);
    if (sp) return sp;
  }
  return null;
}
/** Quién lo añadió, si fue otra persona (en lo compartido contigo). */
export const addedByOther = (r) => (r?.addedBy && state.collab?.email && r.addedBy !== state.collab.email ? r.addedBy : null);
/** «ana» de «ana@gmail.com». */
export const who = (email) => String(email || '').split('@')[0];
/** Texto para el aviso de algo compartido: con quién, o quién te lo compartió. */
export function sharedLabel(sp) {
  if (!sp) return '';
  const a = sp.type === 'drawing' ? 'o' : 'a'; // el dibujo; la carpeta, la rutina
  const others = sp.members.filter((m) => m !== state.collab?.email);
  if (!sp.mine) return `Te l${a} comparte ${sp.owner}`;
  return others.length ? `Compartid${a} con ${others.join(', ')}` : `Compartid${a} (aún sin nadie más)`;
}

/** Trae los posts nuevos de las colecciones de Instagram enlazadas a esas bibliotecas. */
export async function syncInstagram(libs) {
  const created = [];
  const errors = [];
  for (const lib of libs) {
    try {
      const r = await api.syncLibrary(lib.id);
      upsert('libraries', r.library);
      r.created.forEach((v) => upsert('videos', v));
      created.push(...r.created);
      errors.push(...r.errors);
    } catch (e) {
      errors.push(`${lib.name}: ${e.message}`);
      if (/sesión|conecta|verificación/i.test(e.message)) break;
    }
  }
  if (errors.length) state.instagram = await api.igStatus().catch(() => state.instagram);
  emit('data');
  queueDownload(created.filter(canDownload).map((v) => v.id));
  return { created, errors };
}

export const linkedLibraries = () => state.libraries.filter((l) => l.igCollections?.length || l.lists?.length);

// ---------- bibliotecas y carpetas ----------
// La biblioteca principal es la raíz de siempre (root): sus carpetas de arriba no tienen parentId.
// Las demás bibliotecas (shelf) guardan dentro lo suyo: sus carpetas de arriba tienen parentId = su id.
const mainLibrary = () => state.libraries.find((l) => l.root) || state.libraries[0];
export const isTop = (l) => Boolean(l?.root || l?.shelf);
/** Todas las bibliotecas, en el orden que les hayas dado (sin orden: la principal y luego por fecha). */
const mainIsEmpty = () => {
  const m = mainLibrary();
  return !state.videos.some((v) => v.libraryId === m?.id) && !state.libraries.some((l) => !l.root && !l.shelf && !l.parentId);
};
export const shelves = () => [mainLibrary(), ...state.libraries.filter((l) => l.shelf && !l.root)].filter(Boolean)
  .filter((l, _, all) => !(l.root && all.length > 1 && mainIsEmpty()))
  .map((l, i) => [l, l.order ?? (l.root ? -1 : 1e6 + i)])
  .sort((a, b) => a[1] - b[1])
  .map(([l]) => l);
export const shelfName = (l) => (l?.root && (!l.name || l.name === 'General') ? tr('Biblioteca') : l?.name || tr('Biblioteca'));
/** La biblioteca abierta (se recuerda en este ordenador). */
export function activeShelf() {
  let id = null;
  try {
    id = localStorage.getItem('jr-shelf');
  } catch {
    /* sin almacenamiento: la principal */
  }
  const l = libraryById(id);
  return l?.shelf ? l : shelves()[0] || mainLibrary();
}
export function setActiveShelf(id) {
  try {
    localStorage.setItem('jr-shelf', id || '');
  } catch {
    /* solo esta vez */
  }
}
/** La biblioteca de un elemento: subiendo por sus carpetas hasta la de arriba. */
export function shelfOf(libraryId) {
  let l = libraryById(libraryId);
  for (let n = 0; l && !isTop(l) && n < 100; n++) l = libraryById(l.parentId) || mainLibrary();
  return l || mainLibrary();
}
/** Donde va lo suelto de la biblioteca abierta (sin carpeta). */
export const rootLibrary = () => activeShelf();
/** parentId de las carpetas de arriba de la biblioteca abierta. */
export const topParent = () => (activeShelf().root ? null : activeShelf().id);
export const folders = () => state.libraries.filter((l) => !isTop(l));
/** Carpetas que hay justo dentro de otra (null = las de arriba de la biblioteca abierta). */
// En el orden que les hayas dado arrastrándolas (las que no tienen, al final, como se crearon).
export const childFolders = (parentId) => {
  const key = parentId || topParent();
  return folders()
    .filter((l) => (l.parentId || null) === key)
    .sort((a, b) => (a.order ?? Infinity) - (b.order ?? Infinity));
};
/** La carpeta y las de encima, de fuera hacia dentro: [jszz, giros]. */
export function folderPath(lib) {
  const out = [];
  for (let l = lib; l && !isTop(l) && !out.includes(l); l = libraryById(l.parentId)) out.unshift(l);
  return out;
}
/** Ids de las subcarpetas de una carpeta, a cualquier profundidad. */
export function descendantIds(id) {
  const out = [];
  const walk = (pid) => {
    for (const l of childFolders(pid)) {
      if (out.includes(l.id)) continue;
      out.push(l.id);
      walk(l.id);
    }
  };
  walk(id);
  return out;
}
/** Videos de una carpeta y de todas sus subcarpetas. */
export const videosDeep = (id) => {
  const ids = new Set([id, ...descendantIds(id)]);
  return state.videos.filter((v) => ids.has(v.libraryId)).sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
};
export const libraryLabel = (l) => {
  if (isTop(l)) return tr(`${shelfName(l)} (sin carpeta)`);
  const path = folderPath(l).map((x) => x.name).join(' › ') || l?.name || '';
  return shelves().length > 1 ? `${shelfName(shelfOf(l?.id))} › ${path}` : path;
};
/** Dónde se puede poner algo. La principal vacía va oculta, como en la barra de bibliotecas. */
export const libraryChoices = () => [...shelves(), ...folders().sort((a, b) => libraryLabel(a).localeCompare(libraryLabel(b)))];

// ---------- borrar ----------

/** Quita de la selección y de las colas de trabajo lo que ya no existe. */
function forget(ids) {
  const gone = new Set(ids);
  for (let i = selection.length - 1; i >= 0; i--) if (gone.has(selection[i].id)) selection.splice(i, 1);
  jobs.downloads = jobs.downloads.filter((id) => !gone.has(id));
  jobs.analyses = jobs.analyses.filter((id) => !gone.has(id) || (waiting.get(id)?.reject(new Error('Borrado')), waiting.delete(id), false));
  if (gone.has(ui.routineTarget)) ui.routineTarget = null;
}

async function afterDelete(ids) {
  forget(ids);
  await refresh();
  emit('data');
  emit('selection');
  emit('job');
}

/** Borra videos (con sus ejercicios, que también salen de las rutinas). */
export async function removeVideos(ids, client = api) {
  if (!ids.length) return;
  await client.deleteVideos(ids);
  await afterDelete(ids);
}

/** Borra bibliotecas con todos sus videos. Si no queda ninguna, el servidor deja una «General» vacía. */
export async function removeLibraries(ids, client = api) {
  // Si se borran una carpeta y alguna de sus subcarpetas, basta con borrar la de fuera.
  const chosen = new Set(ids);
  const top = ids.filter((id) => !folderPath(libraryById(id)).slice(0, -1).some((a) => chosen.has(a.id)));
  const all = [...new Set(top.flatMap((id) => [id, ...descendantIds(id)]))];
  const videoIds = state.videos.filter((v) => all.includes(v.libraryId)).map((v) => v.id);
  for (const id of top) await client.deleteLibrary(id);
  await afterDelete([...all, ...videoIds]);
}

/** Mueve videos a una carpeta (o a la raíz). */
export async function moveVideos(ids, libraryId, client = api) {
  for (const id of ids) upsert('videos', await client.updateVideo(id, { libraryId }));
  emit('data');
}

/** Mete una carpeta dentro de otra (parentId null = en la Biblioteca). */
export async function moveFolder(id, parentId, client = api) {
  upsert('libraries', await client.updateLibrary(id, { parentId }));
  emit('data');
}

export async function removeRoutine(id) {
  await api.deleteRoutine(id);
  await afterDelete([id]);
}

/** Avisa a las vistas de que algo cambió: kind = 'data' | 'job'. */
export function emit(kind, id = null) {
  window.dispatchEvent(new CustomEvent('store', { detail: { kind, id } }));
}

// ---------- utilidades ----------

export const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Segundos -> "m:ss.s" */
export function fmtTime(t) {
  if (t == null || isNaN(t)) return '–';
  const m = Math.floor(t / 60);
  return `${m}:${(t - m * 60).toFixed(1).padStart(4, '0')}`;
}

/** "1:23.4", "83.4" o "1:23" -> segundos (NaN si no se entiende). */
export function parseTime(s) {
  const parts = String(s).trim().replace(',', '.').split(':');
  if (parts.length > 3 || parts.some((p) => p === '' || isNaN(p))) return NaN;
  return parts.reduce((acc, p) => acc * 60 + parseFloat(p), 0);
}

export function debounce(fn, ms) {
  let t;
  const d = (...a) => {
    clearTimeout(t);
    t = setTimeout(() => fn(...a), ms);
  };
  d.flush = () => {
    clearTimeout(t);
    fn();
  };
  return d;
}

let toastTimer;
export function toast(msg, kind = '') {
  const el = document.getElementById('toast');
  el.textContent = msg;
  el.className = 'show ' + kind;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (el.className = ''), kind === 'error' ? 7000 : 3500);
}

// ---------- consultas ----------

const byIdIn = (list) => (id) => state[list].find((x) => x.id === id);
export const libraryById = byIdIn('libraries');
export const videoById = byIdIn('videos');
export const exerciseById = byIdIn('exercises');
/** El dibujo de una rutina: el de la biblioteca, o la copia que guardó la rutina si ese se borró. */
export const itemExercise = (it) => exerciseById(it.exerciseId) || (it.snap ? { id: it.exerciseId, ...it.snap } : null);
export const routineById = byIdIn('routines');

// En el orden que les hayas dado arrastrándolos; los demás, por fecha (al final).
export const videosOf = (libraryId) => state.videos.filter((v) => !libraryId || v.libraryId === libraryId)
  .sort((a, b) => (a.order ?? Infinity) - (b.order ?? Infinity) || a.createdAt.localeCompare(b.createdAt));
export const exercisesOf = (videoId) => state.exercises.filter((e) => e.videoId === videoId).sort((a, b) => a.start - b.start);

export function upsert(list, item) {
  const i = state[list].findIndex((x) => x.id === item.id);
  if (i >= 0) state[list][i] = item;
  else state[list].push(item);
  return item;
}

// ---------- categorías y orden automático ----------

// Orden típico de una clase de jazz: de calentamiento a suelo y estiramientos.
export const CATEGORIES = ['Calentamiento / aislamientos', 'Centro', 'Kicks y extensiones', 'Giros', 'Saltos', 'Diagonales', 'Suelo', 'Estiramientos', 'Coreografía', 'Posición'];
export const categoryRank = (c) => {
  const i = CATEGORIES.indexOf(c);
  return i < 0 ? CATEGORIES.length : i;
};

/** Ordena ejercicios como una clase (estable: dentro de cada categoría se respeta el orden dado). */
export function autoOrder(exercises) {
  return exercises.map((e, i) => [e, i]).sort((a, b) => categoryRank(a[0].category) - categoryRank(b[0].category) || a[1] - b[1]).map((x) => x[0]);
}

// ---------- miniaturas ----------

export const PLATFORM = { instagram: 'Instagram', youtube: 'YouTube', tiktok: 'TikTok', x: 'X', vimeo: 'Vimeo', web: 'Link', local: 'Archivo' , cloud: 'Nube', spotify: 'Spotify' };
/** Audio: un archivo de música o un link de Spotify (canción, álbum o playlist). */
export const isAudio = (v) => v?.source?.mediaType === 'audio' || v?.source?.platform === 'spotify';
/**
 * Reproductor de Spotify en el elemento el: lo pone solo si Spotify deja verlo sin cuenta. Si no (lista
 * personal o privada), explica por qué y deja abrirla en Spotify.
 */
export async function mountSpotify(el, url) {
  el.innerHTML = '<p class="hint">Cargando Spotify…</p>';
  // Devuelve un objeto que se usa como un <video> (duration, currentTime, play, pause y sus eventos),
  // o null si Spotify no deja ver ese link.
  let info = { ok: null };
  try {
    info = await api.spotifyCheck(url);
  } catch {
    /* sin respuesta: se intenta igual */
  }
  if (info.ok === false) {
    el.innerHTML = `<div class="spotify-off"><p><b>Spotify no deja reproducir esta lista dentro de la app.</b></p><p>Es una lista personal (como Daily Mix, Daylist o Blend) o privada: solo la ve tu cuenta.</p>
      <p class="hint">Si quieres usarla aquí, en Spotify créate una copia pública (en la lista: ⋯ → Añadir a otra lista → Nueva lista, y hazla pública) y pega su link.</p>
      <a class="btn primary" href="${esc(url)}" target="_blank" rel="noopener">Abrir en Spotify ↗</a></div>`;
    return null;
  }
  el.innerHTML = `<iframe src="${esc(spotifyEmbed(url) || '')}" allow="autoplay; clipboard-write; encrypted-media; fullscreen; picture-in-picture" loading="lazy" title="Spotify"></iframe>
    <div class="sp-ctl">
      <button class="sp-btn" data-sp="back" title="10 s atrás" aria-label="10 s atrás">⟲ 10</button>
      <button class="sp-btn sp-main" data-sp="toggle" title="Reproducir" aria-label="Reproducir">▶</button>
      <button class="sp-btn" data-sp="fwd" title="10 s adelante" aria-label="10 s adelante">10 ⟳</button>
      <input type="range" class="sp-seek" min="0" max="1000" value="0" aria-label="Posición" disabled>
      <span class="sp-time">0:00 / 0:00</span>
    </div>`;
  return spotifyControls(el);
}

/**
 * Controles propios bajo el reproductor de Spotify: play/pausa, ±10 s y barra para saltar. Hablan con
 * él por mensajes (como su API oficial: «toggle», «seek»…; él avisa con «ready» y «playback_update»).
 * Spotify no deja cambiar el volumen ni la velocidad desde fuera.
 */
function spotifyControls(el) {
  const frame = el.querySelector('iframe');
  const btn = el.querySelector('[data-sp="toggle"]');
  const seek = el.querySelector('.sp-seek');
  const time = el.querySelector('.sp-time');
  let pos = 0; // segundos
  let dur = 0;
  let paused = true;
  const clock = (t) => `${Math.floor(t / 60)}:${String(Math.floor(t % 60)).padStart(2, '0')}`;
  let ready = false;
  let started = false; // Spotify no dice la duración hasta que empieza a sonar
  const queue = [];
  const post = (msg) => frame.contentWindow?.postMessage(msg, 'https://open.spotify.com');
  const send = (msg) => (ready ? post(msg) : queue.push(msg));
  let vol = 1;
  const sendVolume = () => post({ command: 'jr-volume', value: vol });
  const draw = () => {
    btn.textContent = paused ? '▶' : '❚❚';
    btn.title = btn.ariaLabel = tr(paused ? 'Reproducir' : 'Pausa');
    seek.disabled = !dur;
    if (document.activeElement !== seek) seek.value = dur ? Math.round((pos / dur) * 1000) : 0;
    time.textContent = `${clock(pos)} / ${clock(dur)}`;
  };
  // Lo que ve el resto de la app: como un <video>, con sus mismos eventos.
  const media = new EventTarget();
  const fire = (type) => media.dispatchEvent(new Event(type));
  Object.defineProperties(media, {
    duration: { get: () => dur || NaN },
    paused: { get: () => paused },
    currentTime: { get: () => pos, set: (t) => ((pos = Math.max(0, t)), send({ command: 'seek', timestamp: pos })) },
  });
  // En la web Spotify no deja tocar su volumen; en la app de escritorio, sí (ver desktop/main.js).
  if (/Electron/i.test(navigator.userAgent)) Object.defineProperty(media, 'volume', { get: () => vol, set: (v) => ((vol = Math.max(0, Math.min(1, +v || 0))), sendVolume()) });
  // La primera vez «play» (empieza); después «resume» (sigue donde estaba).
  media.play = () => (paused ? send({ command: started ? 'resume' : 'play' }) : null, Promise.resolve());
  media.pause = () => !paused && send({ command: 'pause' });
  const onMessage = (e) => {
    if (!frame.isConnected) return window.removeEventListener('message', onMessage);
    if (e.source !== frame.contentWindow || e.origin !== 'https://open.spotify.com') return;
    const { type, payload } = e.data || {};
    if (type === 'ready') {
      ready = true;
      post({ command: 'load_complete_ack' });
      queue.splice(0).forEach(post);
      sendVolume();
    }
    if ((type === 'playback_update' || type === 'playback_started') && payload) {
      const hadDur = dur > 0;
      const wasPaused = paused;
      if (Number.isFinite(payload.position)) pos = payload.position / 1000;
      if (Number.isFinite(payload.duration)) dur = payload.duration / 1000;
      if (typeof payload.isPaused === 'boolean') paused = payload.isPaused;
      if (!paused) started = true;
      draw();
      if (!hadDur && dur > 0) fire('loadedmetadata');
      fire('timeupdate');
      if (wasPaused !== paused) fire(paused ? 'pause' : 'play');
      if (wasPaused && !paused) sendVolume(); // por si el audio de Spotify se acaba de crear
      if (paused && dur && pos >= dur - 0.5) fire('ended');
    }
  };
  window.addEventListener('message', onMessage);
  el.addEventListener('click', (e) => {
    const act = e.target.closest('[data-sp]')?.dataset.sp;
    if (act === 'toggle') send({ command: 'toggle' });
    else if (act === 'back' || act === 'fwd') send({ command: 'seek', timestamp: Math.max(0, Math.min(dur || Infinity, pos + (act === 'fwd' ? 10 : -10))) });
  });
  seek.addEventListener('change', () => dur && send({ command: 'seek', timestamp: (seek.value / 1000) * dur }));
  draw();
  return media;
}
/** Reproductor de Spotify incrustado para un link suyo (null si no se reconoce). */
export function spotifyEmbed(url) {
  const m = String(url || '').match(/open\.spotify\.com\/(?:intl-[a-z-]+\/)?(track|album|playlist|episode|show|artist)\/([A-Za-z0-9]+)/i)
    || String(url || '').match(/^spotify:(track|album|playlist|episode|show|artist):([A-Za-z0-9]+)/i);
  return m ? `https://open.spotify.com/embed/${m[1].toLowerCase()}/${m[2]}` : null;
}

/**
 * Reproductor de YouTube incrustado (para un link sin descargar). Devuelve un objeto que se usa como un
 * <video>: duration, currentTime, paused, volume, playbackRate, play, pause y sus eventos. Habla con
 * el reproductor por mensajes (su API oficial «enablejsapi»), sin cargar código de fuera.
 */
export function mountYouTube(el, url) {
  const id = youtubeId(url);
  if (!id) {
    el.innerHTML = '<p class="hint">No se reconoce este link de YouTube.</p>';
    return null;
  }
  const YT = 'https://www.youtube.com';
  el.innerHTML = `<iframe class="yt-frame" src="${YT}/embed/${esc(id)}?enablejsapi=1&playsinline=1&rel=0&origin=${encodeURIComponent(location.origin)}" allow="autoplay; encrypted-media; picture-in-picture; fullscreen" allowfullscreen referrerpolicy="strict-origin-when-cross-origin" title="YouTube"></iframe>`;
  const frame = el.querySelector('iframe');
  let ready = false;
  let pos = 0;
  let dur = 0;
  let paused = true;
  let vol = 1;
  let rate = 1;
  const queue = [];
  const post = (func, args = []) => frame.contentWindow?.postMessage(JSON.stringify({ event: 'command', func, args, id: 1, channel: 'widget' }), YT);
  const send = (func, args) => (ready ? post(func, args) : queue.push([func, args]));
  // El volumen se manda siempre con «unMute»: así nunca se queda en silencio.
  const sendVolume = () => (send('setVolume', [Math.round(vol * 100)]), send(vol > 0 ? 'unMute' : 'mute'));
  const media = new EventTarget();
  const fire = (type) => media.dispatchEvent(new Event(type));
  Object.defineProperties(media, {
    duration: { get: () => dur || NaN },
    paused: { get: () => paused },
    currentTime: { get: () => pos, set: (t) => ((pos = Math.max(0, +t || 0)), send('seekTo', [pos, true])) },
    volume: { get: () => vol, set: (v) => ((vol = Math.max(0, Math.min(1, +v || 0))), sendVolume()) },
    playbackRate: { get: () => rate, set: (r) => ((rate = +r || 1), send('setPlaybackRate', [rate])) },
  });
  media.play = () => (sendVolume(), send('playVideo'), Promise.resolve());
  media.pause = () => send('pauseVideo');
  const listen = () => frame.contentWindow?.postMessage(JSON.stringify({ event: 'listening', id: 1, channel: 'widget' }), YT);
  frame.addEventListener('load', () => {
    listen();
    const t = setInterval(() => (ready || !frame.isConnected ? clearInterval(t) : listen()), 300);
  });
  const state = (st) => {
    // 1 suena, 3 cargando (sigue «en marcha»); 2 pausa; 0 terminado; -1/5 sin empezar.
    const wasPaused = paused;
    paused = !(st === 1 || st === 3);
    if (wasPaused !== paused) fire(paused ? 'pause' : 'play');
    if (st === 0) fire('ended');
  };
  const onMessage = (e) => {
    if (!frame.isConnected) return window.removeEventListener('message', onMessage);
    if (e.source !== frame.contentWindow || !/^https:\/\/www\.youtube(-nocookie)?\.com$/.test(e.origin)) return;
    let d;
    try {
      d = typeof e.data === 'string' ? JSON.parse(e.data) : e.data;
    } catch {
      return;
    }
    if (!d?.event) return;
    if (d.event === 'onReady' || (d.event === 'initialDelivery' && !ready)) {
      if (!ready) {
        ready = true;
        queue.splice(0).forEach(([f, a]) => post(f, a));
        post('setVolume', [Math.round(vol * 100)]);
        post(vol > 0 ? 'unMute' : 'mute');
        if (rate !== 1) post('setPlaybackRate', [rate]);
      }
    }
    if (d.event === 'onError') return fire('error');
    if (d.event === 'onStateChange') state(d.info);
    if ((d.event === 'infoDelivery' || d.event === 'initialDelivery') && d.info) {
      const i = d.info;
      const hadDur = dur > 0;
      if (Number.isFinite(i.duration) && i.duration > 0) dur = i.duration;
      if (!hadDur && dur > 0) fire('loadedmetadata');
      if (Number.isFinite(i.currentTime)) {
        pos = i.currentTime;
        fire('timeupdate');
      }
      if (Number.isFinite(i.playerState)) state(i.playerState);
      // Si YouTube lo dejó en silencio por su cuenta, se le devuelve el sonido.
      if (i.muted === true && vol > 0 && !paused) post('unMute');
    }
  };
  window.addEventListener('message', onMessage);
  return media;
}

/** Dibujo representativo de un ejercicio (el momento clave del medio). */
export function exerciseFigure(ex, size = 120, opts = {}) {
  const kf = ex?.keyframes || [];
  const k = kf[Math.floor((kf.length - 1) / 2)];
  if (k?.img) return `<img class="phase-img" src="/media/${encodeURI(k.img)}" alt="${esc(k.label)}" loading="lazy">`;
  return k ? figureSVG(k.lms, { aspect: k.aspect, size, label: k.label, ...opts }) : figureSVG(null, { size, emptyText: 'Sin dibujo' });
}

export function youtubeId(url) {
  return (String(url || '').match(/(?:v=|youtu\.be\/|shorts\/|embed\/)([A-Za-z0-9_-]{6,})/) || [])[1] || null;
}

/**
 * Miniatura del propio video o foto (en la Biblioteca no salen los dibujos: esos son de las
 * rutinas). Los videos se muestran con una imagen de portada, no con un <video>: pesa menos
 * y no le salen encima los controles que añaden algunas extensiones del navegador.
 */
export function videoThumb(v) {
  const ph = (label, cover = '') =>
    `<div class="ph ph-${esc(v.source.platform)}"><span>${esc(label)}</span>${cover ? `<img class="ph-cover" src="${esc(cover)}" alt="" referrerpolicy="no-referrer" loading="lazy" onerror="this.remove()">` : ''}</div>`;
  if (v.source.mediaType === 'image' && v.source.file) return `<img src="/media/${esc(v.source.file)}" alt="" loading="lazy">`;
  if (isAudio(v)) {
    const sp = v.source.platform === 'spotify';
    const cover = sp ? spotifyCover(v) : null;
    return `<div class="ph ph-audio ph-${esc(v.source.platform)}"${sp ? ` data-sp="${esc(v.source.url || '')}"` : ''}><span>${sp ? 'Spotify' : '♪ Audio'}</span>${cover ? coverImg(cover) : ''}</div>`;
  }
  if (v.poster) return `<img src="/media/${esc(v.poster)}" alt="" loading="lazy">`;
  if (v.source.mediaType === 'video') {
    // Mientras se hace su portada: la del post de Instagram si la hay, o un fondo neutro.
    requestPoster(v.id);
    return `<div class="ph ph-wait"><span>Video</span>${v.source.thumb ? `<img class="ph-cover" src="${esc(v.source.thumb)}" alt="" referrerpolicy="no-referrer" loading="lazy" onerror="this.remove()">` : ''}</div>`;
  }
  const yt = v.source.platform === 'youtube' && youtubeId(v.source.url);
  if (yt) return `<img src="https://i.ytimg.com/vi/${yt}/mqdefault.jpg" alt="" referrerpolicy="no-referrer">`;
  // Aún sin descargar: la portada del post de Instagram, si la hay (si caducó, queda el rótulo).
  return ph(PLATFORM[v.source.platform] || 'Link', v.source.thumb);
}

// ---------- portadas ----------

const posterQueue = [];
const posterFailed = new Set();
let posterBusy = false;

/** Pide (en segundo plano, de una en una) la portada de un video descargado que aún no la tiene. */
const coverImg = (src) => `<img class="ph-cover" src="${esc(src)}" alt="" referrerpolicy="no-referrer" loading="lazy" onerror="this.remove()">`;

/*
 * Carátulas de Spotify (de la canción, el álbum o la lista). Al importar un link se guarda con él;
 * las de los importados antes se piden a Spotify (su oEmbed es público y no pide cuenta) y se
 * apuntan en este dispositivo. Las listas personales o privadas no tienen: quedan en verde.
 */
const SP_COVERS = 'jr-sp-covers';
let spCovers = null;
const spAsked = new Set();
const spCoverCache = () => {
  if (!spCovers) {
    try { spCovers = JSON.parse(localStorage.getItem(SP_COVERS) || '{}') || {}; } catch { spCovers = {}; }
  }
  return spCovers;
};
function spotifyCover(v) {
  const url = v.source.url || '';
  const known = v.source.thumb || spCoverCache()[url];
  if (known || !/^https:\/\/open\.spotify\.com\//i.test(url) || spAsked.has(url)) return known || null;
  spAsked.add(url);
  askSpotifyCover(url);
  return null;
}
async function askSpotifyCover(url) {
  try {
    const r = await fetch(`https://open.spotify.com/oembed?url=${encodeURIComponent(url)}`);
    if (!r.ok) return;
    const src = String((await r.json()).thumbnail_url || '');
    if (!/^https:\/\//i.test(src)) return;
    spCoverCache()[url] = src;
    try { localStorage.setItem(SP_COVERS, JSON.stringify(spCovers)); } catch { /* solo esta vez */ }
    // Se pone en todas las tarjetas de esa lista que haya en pantalla (biblioteca, clase, mosaicos…).
    for (const el of document.querySelectorAll('.ph-spotify[data-sp]')) {
      if (el.dataset.sp === url && !el.querySelector('.ph-cover')) el.insertAdjacentHTML('beforeend', coverImg(src));
    }
  } catch { /* sin conexión: queda en verde */ }
}

export function requestPoster(id) {
  if (posterFailed.has(id) || posterQueue.includes(id)) return;
  posterQueue.push(id);
  setTimeout(pumpPosters);
}

async function pumpPosters() {
  if (posterBusy) return;
  posterBusy = true;
  while (posterQueue.length) {
    const id = posterQueue.shift();
    const v = videoById(id);
    if (!v || v.poster || v.source.mediaType !== 'video' || !v.source.file) continue;
    try {
      const { file } = await api.uploadFrame(await capturePoster(mediaSrc(v)), 'portada.jpg');
      upsert('videos', await api.updateVideoPoster(id, file));
      emit('poster', id);
    } catch (e) {
      posterFailed.add(id);
      console.warn('Sin portada para', v.title, e);
    }
  }
  posterBusy = false;
}

// ---------- trabajos en segundo plano ----------

export const jobs = {
  downloads: [], // ids en cola
  downloading: null,
  analyses: [],
  analyzing: null, // { id, p }
};
const waiting = new Map(); // id de video -> { promise, resolve, reject } (análisis)

export function jobsText() {
  const d = jobs.downloads.length + (jobs.downloading ? 1 : 0);
  const a = jobs.analyses.length + (jobs.analyzing ? 1 : 0);
  const parts = [];
  if (d) parts.push(`Descargando ${d}`);
  if (a) parts.push(`Analizando ${a}${jobs.analyzing ? ` (${Math.round(jobs.analyzing.p * 100)}%)` : ''}`);
  return parts.join(' · ');
}

/**
 * Retoma las descargas pendientes (la cola vive en esta pestaña: si se recargó o se reinició
 * la app a medias, aquí se recupera). Las que ya fallaron no se reintentan solas.
 */
export function resumeDownloads() {
  queueDownload(state.videos.filter((v) => !v.source.file && !v.source.fetchError && canDownload(v)).map((v) => v.id));
}

export function queueDownload(ids) {
  for (const id of ids) if (!jobs.downloads.includes(id) && jobs.downloading !== id) jobs.downloads.push(id);
  emit('job');
  pumpDownloads();
}

let downloadingNow = false;
const netRetries = new Map(); // id -> intentos tras cortes de conexión
async function pumpDownloads() {
  if (downloadingNow) return;
  downloadingNow = true;
  const failed = [];
  while (jobs.downloads.length) {
    const id = (jobs.downloading = jobs.downloads.shift());
    emit('job', id);
    const v = videoById(id);
    if (!v || v.source.file) continue;
    try {
      // Solo se descarga: los dibujos se sacan al crear una rutina con lo seleccionado.
      upsert('videos', await api.fetchVideo(id));
      requestPoster(id);
      emit('data', id);
    } catch (e) {
      // Sin respuesta del servidor (se reinició o se cortó la conexión): no es culpa del
      // video, se vuelve a intentar un poco después (hasta 3 veces).
      const tries = (netRetries.get(id) || 0) + 1;
      if (e instanceof TypeError && tries <= 3) {
        netRetries.set(id, tries);
        setTimeout(() => queueDownload([id]), 5000 * tries);
      } else {
        failed.push(`${v.title}: ${tr(e.message)}`);
        upsert('videos', { ...v, source: { ...v.source, fetchError: e.message } });
        emit('data', id);
      }
    }
    await sleep(500);
  }
  jobs.downloading = null;
  downloadingNow = false;
  emit('job');
  if (failed.length) toast(`No se pudieron descargar ${failed.length}:\n${failed.slice(0, 3).join('\n')}`, 'error');
}

/**
 * Pone videos en cola para sacar sus dibujos. La promesa termina cuando acaban todos.
 * Normal: los tramos marcados en el timeline, o todo el video si no hay ninguno.
 * force: extracción automática de todo el video (botón «Extraer automáticamente»).
 */
export function queueAnalysis(ids, { force = false } = {}) {
  const promises = ids.map((id) => {
    if (!waiting.has(id)) {
      let resolve, reject;
      const promise = new Promise((res, rej) => ((resolve = res), (reject = rej)));
      waiting.set(id, { promise, resolve, reject, force });
      jobs.analyses.push(id);
    }
    return waiting.get(id).promise;
  });
  emit('job');
  pumpAnalyses();
  return Promise.all(promises);
}

let analyzingNow = false;
async function pumpAnalyses() {
  if (analyzingNow) return;
  analyzingNow = true;
  while (jobs.analyses.length) {
    const id = jobs.analyses.shift();
    const w = waiting.get(id);
    jobs.analyzing = { id, p: 0 };
    emit('job', id);
    try {
      const onProgress = (p) => {
        jobs.analyzing = { id, p };
        emit('job', id);
      };
      await (w.force ? autoExtract(id, onProgress) : extractVideo(id, onProgress));
      w.resolve();
    } catch (e) {
      toast(`No se pudo analizar «${videoById(id)?.title}»: ${e.message}`, 'error');
      w.reject(e);
    } finally {
      waiting.delete(id);
      emit('data', id);
    }
  }
  jobs.analyzing = null;
  analyzingNow = false;
  emit('job');
}

export const isAnalyzing = (id) => jobs.analyzing?.id === id || jobs.analyses.includes(id);

// ---------- extracción de ejercicios ----------

const mediaSrc = (v) => `/media/${v.source.file}`;

/**
 * Viñetas de las fases: la persona real de cada fase, recortada y dibujada (estilo póster).
 * Se guardan en el servidor y quedan en keyframe.img. Si fallan, se usan las figuras dibujadas.
 */
async function addIllustrations(v, keyframes, onProgress = () => {}) {
  try {
    const blobs = await illustratePhases(mediaSrc(v), keyframes, { isImage: v.source.mediaType === 'image', onProgress });
    for (let j = 0; j < keyframes.length; j++) {
      if (blobs[j]) keyframes[j].img = (await api.uploadFrame(blobs[j])).file;
    }
  } catch (e) {
    console.warn('No se pudieron hacer las viñetas:', e);
  }
  onProgress(1);
  return keyframes;
}

function dedupeTitles(list) {
  const seen = {};
  for (const e of list) {
    seen[e.title] = (seen[e.title] || 0) + 1;
    if (seen[e.title] > 1) e.title = `${e.title} ${seen[e.title]}`;
  }
  return list;
}

/**
 * Extracción automática: separa el video en ejercicios (pausas entre ellos) y saca de
 * cada uno sus momentos clave dibujados y su técnica. Sustituye los ejercicios
 * automáticos anteriores del video; los manuales se conservan.
 */
export async function autoExtract(videoId, onProgress = () => {}) {
  const v = videoById(videoId);
  if (!v?.source.file) throw new Error('el video aún no está descargado');
  const src = mediaSrc(v);
  const found = [];

  if (v.source.mediaType === 'image') {
    const pose = await detectPose(await loadImage(src));
    if (pose) {
      const r = analyze([{ t: 0, ...pose }], { count: 1 });
      found.push({ title: r.suggestedTitle || v.title, start: 0, end: 0, keyframes: r.keyframes, technique: r.technique, category: r.category });
    }
  } else {
    const duration = await videoDuration(src);
    // 1ª pasada (todo el video, más espaciada) para encontrar dónde empieza y acaba cada ejercicio.
    const MAX = 300;
    const step1 = Math.max(duration / MAX, 0.15);
    const pass1 = await samplePoses(src, { maxFrames: MAX, minStep: 0.15, onProgress: (p) => onProgress(p * 0.4) });
    const segs = segmentExercises(pass1.frames, { duration });
    for (let i = 0; i < segs.length; i++) {
      const s = segs[i];
      // 2ª pasada (solo el tramo, más densa) si la primera fue demasiado espaciada.
      const frames =
        step1 <= 0.25
          ? pass1.frames.filter((f) => f.t >= s.start && f.t <= s.end)
          : (await samplePoses(src, { start: s.start, end: s.end, maxFrames: 120, onProgress: (p) => onProgress(0.4 + (0.35 * (i + p)) / segs.length) })).frames;
      const r = analyze(frames, { count: 4 });
      if (!r.keyframes.length) continue;
      found.push({ title: r.suggestedTitle || tr(`Ejercicio ${i + 1}`), start: s.start, end: s.end, keyframes: r.keyframes, technique: r.technique, category: r.category });
    }
  }
  if (!found.length) throw new Error('no se detectó a ninguna persona');
  for (let i = 0; i < found.length; i++) {
    await addIllustrations(v, found[i].keyframes, (p) => onProgress(0.75 + (0.25 * (i + p)) / found.length));
  }
  onProgress(1);
  await api.saveAuto(videoId, dedupeTitles(found));
  await refresh(); // también quita de las rutinas los ejercicios automáticos sustituidos
  return exercisesOf(videoId);
}

/** Tramos marcados en el timeline que aún no tienen dibujos. */
export const markedSegments = (videoId) => exercisesOf(videoId).filter((e) => e.mode === 'manual' && !e.keyframes?.length);

/** Lo que falta por sacar de un video: sus tramos marcados, o todo el video si no tiene nada. */
export const needsExtraction = (v) => Boolean(v.source.file) && (!exercisesOf(v.id).length || markedSegments(v.id).length > 0);

async function extractVideo(videoId, onProgress = () => {}) {
  const v = videoById(videoId);
  if (!v?.source.file) throw new Error('el video aún no está descargado');
  const marked = v.source.mediaType === 'video' ? markedSegments(videoId) : [];
  if (marked.length) {
    const failed = [];
    for (let i = 0; i < marked.length; i++) {
      const e = marked[i];
      try {
        await manualExtract(videoId, e.start, e.end ?? e.start + 3, { exerciseId: e.id, onProgress: (p) => onProgress((i + p) / marked.length) });
      } catch (err) {
        failed.push(`${fmtTime(e.start)}–${fmtTime(e.end)}: ${tr(err.message)}`);
      }
    }
    if (failed.length === marked.length) throw new Error(failed.join('; '));
    if (failed.length) toast(`«${v.title}»: ${failed.join('; ')}`, 'error');
    return exercisesOf(videoId);
  }
  if (!exercisesOf(videoId).length) return autoExtract(videoId, onProgress);
  return exercisesOf(videoId);
}

/**
 * Extracción manual de un tramo elegido en el timeline. Con exerciseId rehace ese
 * ejercicio (respetando título y categoría si se editaron a mano); si no, crea uno nuevo.
 */
export async function manualExtract(videoId, start, end, { count = 4, exerciseId = null, aiPrompt = '', onProgress } = {}) {
  const v = videoById(videoId);
  const { frames } = await samplePoses(mediaSrc(v), { start, end, maxFrames: 150, minStep: 0.1, onProgress: (p) => onProgress?.(p * 0.8) });
  if (!frames.length) throw new Error('no se detecta a ninguna persona en ese tramo');
  const r = analyze(frames, { count });
  await addIllustrations(v, r.keyframes, (p) => onProgress?.(0.8 + p * 0.2));
  const data = { start, end, mode: 'manual', keyframes: r.keyframes, technique: r.technique };
  if (aiPrompt) data.aiPrompt = aiPrompt;
  const old = exerciseId && exerciseById(exerciseId);
  if (old) {
    if (!old.titleLocked) data.title = r.suggestedTitle || old.title;
    if (!old.categoryLocked) data.category = r.category;
    return upsert('exercises', await api.updateExercise(old.id, data));
  }
  const n = exercisesOf(videoId).length + 1;
  return upsert('exercises', await api.createExercise({ videoId, title: r.suggestedTitle || tr(`Ejercicio ${n}`), category: r.category, ...data }));
}

/** Un dibujo más de la foto, en un ejercicio nuevo: los que ya tiene se quedan. */
export async function imageExtract(videoId, { aiPrompt = '', onProgress } = {}) {
  const v = videoById(videoId);
  const pose = await detectPose(await loadImage(mediaSrc(v)));
  if (!pose) throw new Error('no se detectó a ninguna persona');
  const r = analyze([{ t: 0, ...pose }], { count: 1 });
  await addIllustrations(v, r.keyframes, (p) => onProgress?.(0.3 + p * 0.7));
  const base = r.suggestedTitle || v.title;
  const taken = new Set(exercisesOf(videoId).map((e) => e.title));
  let title = base;
  for (let n = 2; taken.has(title); n++) title = `${base} ${n}`;
  return upsert('exercises', await api.createExercise({ videoId, title, category: r.category, start: 0, end: 0, mode: 'manual', keyframes: r.keyframes, technique: r.technique, aiPrompt }));
}

/** Aviso antes de borrar dibujos: las rutinas que los usan, o que llevan viñetas suyas. */
export function usedInRoutines(exIds) {
  const files = new Set(exIds.flatMap((id) => (exerciseById(id)?.keyframes || []).map((k) => k.img)).filter(Boolean));
  const names = state.routines
    .filter((r) => r.items.some((it) => exIds.includes(it.exerciseId) || it.extra?.some((k) => files.has(k.img))))
    .map((r) => `«${r.name}»`);
  return names.length ? `Está en estas rutinas: ${names.join(', ')}.` : '';
}

/**
 * Una fase más para un ejercicio, del fotograma del segundo t: con su viñeta dibujada igual que las
 * que se sacan de un tramo (no solo la figura de palitos). null si no se ve a nadie.
 */
export async function frameKeyframe(videoId, t) {
  const v = videoById(videoId);
  const [f] = await posesAt(mediaSrc(v), [t]);
  if (!f) return null;
  const keyframes = [{ t: f.t, aspect: Math.round(f.aspect * 1000) / 1000, lms: f.lms, label: labelPose(f.lms, f.aspect) }];
  await addIllustrations(v, keyframes);
  return keyframes[0];
}

/** Modo manual: una viñeta por cada fotograma elegido, en un ejercicio nuevo. */
export async function framesExtract(videoId, times, { aiPrompt = '', onProgress } = {}) {
  const v = videoById(videoId);
  const frames = await posesAt(mediaSrc(v), times, (p) => onProgress?.(p * 0.7));
  // Sin persona entera (unos pies, un detalle) la IA Premium dibuja lo que hay en el fotograma.
  const style = state.ai?.styles.find((s) => s.id === state.ai.style);
  const byAi = Boolean(state.ai?.premium && style && !style.free);
  if (!frames.length && !byAi) throw new Error('no se detecta a ninguna persona en esos fotogramas');
  const r = frames.length ? analyze(frames, { count: frames.length }) : null;
  const keyframes = frames.map((f) => ({ t: f.t, aspect: Math.round(f.aspect * 1000) / 1000, lms: f.lms, label: labelPose(f.lms, f.aspect) }));
  await addIllustrations(v, keyframes, (p) => onProgress?.(0.7 + p * 0.3));
  if (byAi) {
    for (const t of times.filter((x) => !frames.some((f) => f.t === Math.round(x * 100) / 100))) {
      const { blob, aspect } = await frameBlob(mediaSrc(v), t);
      keyframes.push({ t: Math.round(t * 100) / 100, aspect: Math.round(aspect * 1000) / 1000, img: (await api.uploadFrame(blob, 'fase.jpg')).file, label: '' });
    }
    keyframes.sort((a, b) => a.t - b.t);
  }
  const title = r?.suggestedTitle || `Ejercicio ${exercisesOf(videoId).length + 1}`;
  const ex = upsert('exercises', await api.createExercise({ videoId, title, category: r?.category || '', start: keyframes[0].t, end: keyframes.at(-1).t, mode: 'manual', keyframes, technique: r?.technique || { summary: '', tags: [], cues: [] }, aiPrompt }));
  return { ex, skipped: times.length - keyframes.length };
}

// ---------- selección y rutinas ----------

/** Preferencias de la interfaz entre vistas (p. ej. a qué rutina añadir desde la biblioteca). */
// returnToDraw: se fue a un video a elegir su tramo desde el panel de sacar dibujos.
// newDrawings: dibujos recién sacados, que Rutinas muestra ya seleccionados.
export const ui = { routineTarget: null, openPanel: null, returnToDraw: null, newDrawings: null };

/** Lo seleccionado en la biblioteca, en el orden en que se marcó: [{ type: 'library'|'video', id }]. */
export const selection = [];

export function toggleSelected(type, id) {
  const i = selection.findIndex((s) => s.type === type && s.id === id);
  if (i >= 0) selection.splice(i, 1);
  else selection.push({ type, id });
  emit('selection');
}
/** Posición en la selección (0, 1, …) o -1 si no está seleccionado. */
export const selectedIndex = (type, id) => selection.findIndex((s) => s.type === type && s.id === id);

/** Videos de la selección, en orden y sin repetir. */
export function selectedVideos() {
  const out = [];
  for (const s of selection) {
    const list = s.type === 'library' ? videosDeep(s.id) : [videoById(s.id)].filter(Boolean);
    for (const v of list) if (!out.includes(v)) out.push(v);
  }
  return out;
}

/**
 * Saca los dibujos de lo seleccionado en la Biblioteca (sus tramos marcados, o todo el video).
 * Los que ya los tienen no se repiten. Devuelve { exercises (con dibujos, en orden), unusable }.
 */
export async function extractSelection({ onStatus = () => {} } = {}) {
  const videos = selectedVideos();
  const pending = videos.filter(needsExtraction);
  const unusable = videos.filter((v) => !v.source.file && !exercisesOf(v.id).length);
  if (pending.length) {
    // Aquí (y solo aquí, o en el botón de cada video) se sacan los ejercicios y sus dibujos.
    const ids = pending.map((v) => v.id);
    const tick = () => {
      const done = ids.filter((id) => !isAnalyzing(id)).length;
      const p = ids.includes(jobs.analyzing?.id) ? jobs.analyzing.p : 0;
      onStatus(`Sacando dibujos: ${Math.min(done + 1, ids.length)} de ${ids.length} (${Math.round(p * 100)}%)…`);
    };
    window.addEventListener('store', tick);
    try {
      const all = queueAnalysis(ids).catch(() => {});
      tick();
      await all;
    } finally {
      window.removeEventListener('store', tick);
    }
  }
  const exercises = videos.flatMap((v) => exercisesOf(v.id)).filter((e) => e.keyframes?.length);
  if (!exercises.length) throw new Error('No se pudo sacar ningún dibujo de lo seleccionado (¿videos sin descargar o sin nadie bailando en el tramo?)');
  return { exercises, unusable };
}

/** Ejercicios con dibujos (los que se ven en Rutinas → Dibujos), del más nuevo al más viejo. */
// Los que aún no se han colocado a mano van delante, del más nuevo al más antiguo.
export const drawings = () => state.exercises.filter((e) => e.keyframes?.length)
  .sort((a, b) => (a.drawOrder ?? -1) - (b.drawOrder ?? -1) || String(b.createdAt).localeCompare(String(a.createdAt)));

/**
 * Crea una rutina (o añade a una existente) con esos dibujos.
 * order: 'manual' (el orden en que se eligieron) | 'auto' (como una clase).
 */
export async function routineFrom(exerciseIds, { name, order = 'manual', routineId = null, tableStyle = 'classic' }) {
  let exs = exerciseIds.map(exerciseById).filter(Boolean);
  if (!exs.length) throw new Error('Elige al menos un dibujo');
  if (order === 'auto') exs = autoOrder(exs);
  const items = exs.map((e) => ({ exerciseId: e.id, reps: '', notes: '' }));
  let routine;
  if (routineId) {
    const r = routineById(routineId);
    routine = await api.updateRoutine(routineId, { items: [...r.items, ...items] });
  } else {
    routine = await api.createRoutine({ name, items, tableStyle });
  }
  upsert('routines', routine);
  return routine;
}

// ---------- rutinas ancladas arriba en las bibliotecas ----------

/** Bibliotecas donde se ve la rutina (las de antes, con pinned, en la principal). */
export function pinnedShelves(r) {
  const ids = r?.pinnedIn ?? (r?.pinned ? [mainLibrary()?.id] : []);
  return ids.filter((id) => libraryById(id));
}
export const isPinnedIn = (r, shelfId) => pinnedShelves(r).includes(shelfId);
/** Ancla la rutina justo en esas bibliotecas. */
export async function setPinnedShelves(id, shelfIds) {
  upsert('routines', await api.updateRoutine(id, { pinnedIn: shelfIds, pinned: shelfIds.length > 0 }));
  emit('data');
}
/** Pone (en la biblioteca abierta) o quita (de todas, o de shelfId) unas rutinas. */
export async function pinRoutines(ids, pinned, shelfId = null, client = api) {
  for (const id of ids) {
    const r = state.routines.find((x) => x.id === id);
    const now = pinnedShelves(r);
    const next = pinned ? [...new Set([...now, activeShelf().id])] : shelfId ? now.filter((x) => x !== shelfId) : [];
    upsert('routines', await client.updateRoutine(id, { pinnedIn: next, pinned: next.length > 0 }));
  }
  emit('data');
}

// ---------- pregunta antes de algo importante (en vez del confirm() de Windows) ----------

/**
 * Diálogo con el estilo de la app. Devuelve true si se acepta. El botón dice lo que se va a
 * hacer («Borrar», «Desconectar»…) y va en rojo si es algo que no se deshace.
 */
export function ask(message) {
  return new Promise((resolve) => {
    const verb = /^¿?\s*(Borrar|Eliminar|Quitar|Desconectar|Salir|Cerrar|Dejar)/i.exec(message)?.[1];
    const danger = /^(Borrar|Eliminar|Quitar)$/i.test(verb || '') || /no se puede deshacer/i.test(message);
    const label = verb ? verb[0].toUpperCase() + verb.slice(1).toLowerCase() : 'Aceptar';
    const dlg = document.createElement('dialog');
    dlg.className = 'ask';
    dlg.innerHTML = `<p>${esc(message)}</p>
      <footer><button class="btn ghost" value="no">Cancelar</button><button class="btn ${danger ? 'danger-solid' : 'primary'}" value="yes">${esc(label)}</button></footer>`;
    document.body.append(dlg);
    const done = (ok) => {
      dlg.close();
      dlg.remove();
      resolve(ok);
    };
    dlg.addEventListener('click', (e) => {
      if (e.target === dlg) return done(false); // clic fuera
      const b = e.target.closest('button');
      if (b) done(b.value === 'yes');
    });
    dlg.addEventListener('cancel', (e) => {
      e.preventDefault();
      done(false);
    });
    dlg.showModal();
    dlg.querySelector(danger ? '[value="no"]' : '[value="yes"]').focus();
  });
}
