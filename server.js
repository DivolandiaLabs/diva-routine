// Servidor local sin dependencias: sirve la app, guarda los datos en db.json y los
// archivos subidos o descargados en uploads/. Escucha solo en 127.0.0.1.
//
// Modelo: bibliotecas -> videos (o fotos) -> ejercicios (tramos del video con sus
// momentos clave dibujados y su técnica) -> rutinas (lista ordenada de ejercicios).
//
// Varios ordenadores: la carpeta de datos puede ser una compartida (disco de red, OneDrive…)
// que usan todas las instalaciones (Ajustes en la app, o config.json). Lo de cada ordenador
// (la sesión de Instagram) se queda siempre en su carpeta data/ local.
import http from 'node:http';
import { LibraryHistory } from './library-history.js';
const libraryHistory = new LibraryHistory();
let libraryActionChain = Promise.resolve();
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as ig from './instagram.js';
import * as social from './social.js';
import * as cloud from './cloud.js';
import * as google from './google.js';
import * as mega from './mega.js';
import * as ai from './ai.js';
import * as backup from './backup.js';
import { createCollab, RULES } from './collab.js';
import { normalizeTableStyle } from './public/js/routine-styles.js';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(ROOT, 'public');
const LOCAL_DIR = process.env.JR_LOCAL_DIR ? path.resolve(process.env.JR_LOCAL_DIR) : path.join(ROOT, 'data');
const CONFIG_FILE = process.env.JR_CONFIG ? path.resolve(process.env.JR_CONFIG) : path.join(ROOT, 'config.json');
const RESTART_CODE = 75; // el lanzador vuelve a arrancar el servidor si sale con este código

// %OneDrive%, %USERPROFILE%… en la ruta, para que la misma config valga en varios ordenadores.
const expandEnv = (p) => String(p).replace(/%([^%]+)%/g, (all, k) => process.env[k] ?? all);
function readConfig() {
  try {
    return JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
  } catch {
    return {};
  }
}
const config = readConfig();
const DATA_DIR = process.env.JR_DATA_DIR
  ? path.resolve(process.env.JR_DATA_DIR)
  : config.dataDir ? path.resolve(expandEnv(config.dataDir)) : LOCAL_DIR;
const SHARED = DATA_DIR !== LOCAL_DIR;
const UPLOAD_DIR = path.join(DATA_DIR, 'uploads');
const DB_FILE = path.join(DATA_DIR, 'db.json');
const PRESENCE_DIR = path.join(DATA_DIR, 'presencia');
const HOST = process.env.JR_HOST || os.hostname();
let PORT = Number(process.env.PORT) || 5177; // en la app de escritorio, otro libre si ese está ocupado
// App de escritorio (Windows): la ventana, las actualizaciones y reiniciar los pone desktop/main.js.
const DESKTOP = globalThis.jrDesktop || null;

const MIME = {
  '.mp3': 'audio/mpeg', '.m4a': 'audio/mp4', '.aac': 'audio/aac', '.wav': 'audio/wav', '.ogg': 'audio/ogg', '.oga': 'audio/ogg', '.opus': 'audio/ogg', '.flac': 'audio/flac',
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.mov': 'video/quicktime',
  '.webm': 'video/webm',
  '.mkv': 'video/x-matroska',
};
const VIDEO_EXT = new Set(['.mp4', '.m4v', '.mov', '.webm', '.mkv']);
const IMAGE_EXT = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif']);
// Audio: canciones o música para las clases.
const AUDIO_EXT = new Set(['.mp3', '.m4a', '.aac', '.wav', '.ogg', '.oga', '.opus', '.flac']);

fs.mkdirSync(LOCAL_DIR, { recursive: true });
// Si la carpeta compartida no está disponible (disco de red apagado, nube sin sincronizar),
// no se usan los datos locales a escondidas: la app lo dice y deja cambiar la carpeta.
let dataError = null;
try {
  fs.mkdirSync(UPLOAD_DIR, { recursive: true });
} catch (e) {
  dataError = `No puedo abrir la carpeta de datos «${DATA_DIR}» (${e.code || e.message}). ¿Está encendido el disco de red o sincronizada la nube? Cuando lo esté, cierra y vuelve a abrir la app, o elige otra carpeta en Ajustes.`;
  console.error(dataError);
}
ig.initInstagram(LOCAL_DIR);
ai.initAi(LOCAL_DIR);
social.initSocial(LOCAL_DIR);
// El identificador de Google y la configuración de Firebase van junto a la app (valen para todos
// tus ordenadores y para quien se la pases); la sesión, en data/ local.
google.initGoogle({
  clientFile: process.env.JR_GOOGLE_CLIENT ? path.resolve(process.env.JR_GOOGLE_CLIENT) : path.join(ROOT, 'google-client.json'),
  firebaseFile: process.env.JR_FIREBASE ? path.resolve(process.env.JR_FIREBASE) : path.join(ROOT, 'firebase-config.json'),
  localDir: LOCAL_DIR,
});
// MEGA: la sesión (nunca la contraseña), cifrada por el sistema con la app de escritorio.
mega.initMega({ localDir: LOCAL_DIR, crypt: DESKTOP?.protect || null });
google.loadProfile().catch(() => {}); // foto de la cuenta, si aún no la tiene

const newId = () => crypto.randomBytes(6).toString('hex');
const now = () => new Date().toISOString();
const fail = (status, message) => Object.assign(new Error(message), { status });

// ---------- base de datos (JSON en disco) ----------

let db = dataError ? { libraries: [], videos: [], exercises: [], routines: [], routineTabs: [], seqFolders: [], deleted: {} } : loadDb();

// Lee un JSON reintentando unos segundos si está ocupado (al actualizar, la app anterior puede
// tenerlo abierto todavía, o el antivirus estar escaneando el archivo recién instalado/escrito).
// Si de verdad no existe (primera vez) devuelve null; si no se puede leer, lanza el error.
function readJsonSync(file, tries = 60) {
  for (let i = 1; ; i++) {
    try {
      return JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (e) {
      if (e.code === 'ENOENT') {
        // Casi siempre es la primera vez (no hay archivo aún), pero justo al actualizar el
        // archivo puede desaparecer un instante por el propio sistema (otro ordenador
        // guardando con su «escribe y renombra», el antivirus, etc.). Unos reintentos cortos
        // cubren ese hueco sin notarse en un arranque de verdad-primera-vez.
        if (i >= 5) return null;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 150);
        continue;
      }
      if (i >= tries) throw e;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 250);
    }
  }
}

function loadDb() {
  let parsed = {};
  try {
    parsed = readJsonSync(DB_FILE) || {}; // sin archivo: primera vez
  } catch (e) {
    // Nunca se arranca vacío encima de unos datos que no se han podido leer: así no se pisan.
    dataError = `No pude leer tus datos (${e.code || e.message}). Cierra y vuelve a abrir la app; tus datos siguen en «${DB_FILE}».`;
    console.error(dataError);
  }
  const data = {
    libraries: parsed.libraries || [],
    videos: parsed.videos || [],
    exercises: [],
    routines: parsed.routines || [],
    routineTabs: parsed.routineTabs || [], // pestañas de grupos en el Creador de rutinas
    seqFolders: parsed.seqFolders || [], // carpetas de secuencias de ejercicios en el Creador de rutinas
    deleted: parsed.deleted || {}, // id -> cuándo se borró (para sincronizar borrados)
  };
  if (!data.libraries.length) data.libraries.push({ id: newId(), name: 'General', createdAt: now() });
  // Una biblioteca es la raíz (lo que no está en ninguna carpeta); las demás se ven como carpetas.
  if (!data.libraries.some((l) => l.root)) (data.libraries.find((l) => l.name === 'General') || data.libraries[0]).root = true;

  // Versión anterior: cada "ejercicio" llevaba su propio video. Se separa en video + ejercicio.
  for (const old of parsed.exercises || []) {
    if (!old.source) {
      data.exercises.push(old);
      continue;
    }
    data.videos.push({
      id: old.id,
      libraryId: data.libraries[0].id,
      title: old.title,
      titleLocked: Boolean(old.titleLocked),
      source: { kind: old.source.kind, url: old.source.url || '', platform: old.source.platform, file: old.source.file, mediaType: old.source.mediaType },
      createdAt: old.createdAt || now(),
    });
    if (old.keyframes?.length) {
      const exId = newId();
      data.exercises.push({
        id: exId,
        videoId: old.id,
        title: old.title,
        start: old.segment?.start ?? 0,
        end: old.segment?.end ?? null,
        mode: old.extraction === 'manual' ? 'manual' : 'auto',
        keyframes: old.keyframes,
        technique: old.technique,
        category: old.category || '',
        notes: old.notes || '',
        createdAt: old.createdAt || now(),
      });
      for (const r of data.routines) for (const it of r.items) if (it.exerciseId === old.id) it.exerciseId = exId;
    }
  }
  const ids = new Set(data.exercises.map((e) => e.id));
  for (const r of data.routines) r.items = r.items.filter((it) => ids.has(it.exerciseId) || it.snap);
  return data;
}

// ---------- fecha de cambio de cada elemento y registro de borrados ----------
// Para juntar los cambios de varios ordenadores (sincronizar con Google) hace falta saber qué
// versión de cada elemento es la más nueva y qué se borró. Se calcula solo al guardar,
// comparando con lo último guardado: así no hay que tocarlo en cada sitio que cambia datos.

const COLLECTIONS = ['libraries', 'videos', 'exercises', 'routines', 'routineTabs', 'seqFolders'];
const recordKey = (r) => {
  const { updatedAt, ...rest } = r;
  return JSON.stringify(rest);
};
let savedSnap = new Map(); // id -> cómo estaba al guardarlo (sin updatedAt)
function rememberSaved(data) {
  libraryHistory.resetBaseline(data);
  savedSnap = new Map();
  for (const c of COLLECTIONS) for (const r of data[c]) savedSnap.set(r.id, recordKey(r));
}
rememberSaved(db);

/** Fecha de un cambio: ahora, o justo después de la que tenía si esa era «del futuro» (otro reloj adelantado). */
const laterThan = (prev, t) => (prev && prev >= t ? new Date(Date.parse(prev) + 1).toISOString() : t);
function stampChanges() {
  const t = now();
  const present = new Set();
  for (const c of COLLECTIONS) {
    for (const r of db[c]) {
      present.add(r.id);
      if (savedSnap.get(r.id) !== recordKey(r)) {
        r.updatedAt = laterThan(r.updatedAt, t);
        savedSnap.set(r.id, recordKey(r));
        delete db.deleted[r.id]; // si vuelve a existir, ya no está borrado
      }
    }
  }
  for (const id of [...savedSnap.keys()]) {
    if (!present.has(id)) {
      db.deleted[id] = t;
      savedSnap.delete(id);
    }
  }
  const old = Date.now() - 120 * 864e5; // los borrados de hace más de 4 meses ya no hacen falta
  for (const [id, at] of Object.entries(db.deleted)) if (Date.parse(at) < old) delete db.deleted[id];
}

let saveChain = Promise.resolve();
function saveDb() {
  if (dataError) return Promise.reject(Object.assign(new Error(dataError), { status: 503 }));
  libraryHistory.capture(db);
  stampChanges();
  onLocalChange();
  // Escritura atómica y serializada para no corromper el archivo.
  saveChain = saveChain.then(async () => {
    const tmp = `${DB_FILE}.${HOST}.tmp`;
    await fsp.writeFile(tmp, JSON.stringify(db, null, 2));
    await fsp.rename(tmp, DB_FILE);
    diskStamp = await stampOf();
  });
  return saveChain;
}

// ---------- varios ordenadores sobre la misma carpeta ----------

// Huella del db.json en disco: si cambia sin haberlo escrito nosotros, lo escribió otro ordenador.
let diskStamp = null;
// Cambia al cargar cambios de fuera: los navegadores se ponen al día. En la web se guarda, porque
// el navegador duerme y despierta este servidor a menudo, y al despertar no hay nada nuevo.
const VERSION_FILE = path.join(DATA_DIR, 'data-version.txt');
let dataVersion = 0;
function bumpData() {
  dataVersion = Date.now();
  if (globalThis.jrWeb) fsp.writeFile(VERSION_FILE, String(dataVersion)).catch(() => {});
}
try {
  dataVersion = globalThis.jrWeb ? Number(fs.readFileSync(VERSION_FILE, 'utf8')) || 0 : 0;
} catch {
  /* aún no guardada */
}
if (!dataVersion) bumpData();
async function stampOf() {
  try {
    const s = await fsp.stat(DB_FILE);
    return `${s.mtimeMs}:${s.size}`;
  } catch {
    return null;
  }
}

/** Si otro ordenador cambió los datos, se cargan (antes de atender cada petición y cada pocos segundos). */
async function syncFromDisk() {
  if (dataError) return;
  const st = await stampOf();
  if (!st || st === diskStamp) return;
  await saveChain.catch(() => {}); // que no sea una escritura nuestra a medias
  const st2 = await stampOf();
  if (!st2 || st2 === diskStamp) return;
  try {
    db = loadDb();
    rememberSaved(db);
    diskStamp = st2;
    bumpData();
    console.log('[sincronizar] cargados los cambios de otro ordenador');
  } catch (e) {
    console.error('[sincronizar] no se pudo leer db.json (¿a medio copiar?):', e.message);
  }
}

// «Estoy abierta»: cada instalación deja aquí su nombre y la hora; así las demás avisan.
const presenceFile = path.join(PRESENCE_DIR, HOST.replace(/[^\w.-]/g, '_') + '.json');
async function beat() {
  if (dataError || !SHARED) return;
  try {
    await fsp.mkdir(PRESENCE_DIR, { recursive: true });
    await fsp.writeFile(presenceFile, JSON.stringify({ host: HOST, at: Date.now() }));
  } catch {
    /* sin acceso: ya se verá en la siguiente */
  }
}
async function othersOpen() {
  if (!SHARED || dataError) return [];
  try {
    const out = [];
    for (const f of await fsp.readdir(PRESENCE_DIR)) {
      if (path.join(PRESENCE_DIR, f) === presenceFile) continue;
      const p = JSON.parse(await fsp.readFile(path.join(PRESENCE_DIR, f), 'utf8'));
      if (Date.now() - p.at < 75000) out.push(p.host);
    }
    return out;
  } catch {
    return [];
  }
}

// ---------- sincronizar con tu cuenta de Google (Google Drive) ----------
// Los datos se guardan también en la carpeta privada de la app en tu Drive. Cada ordenador
// donde inicias sesión baja los cambios de los demás y los junta con los suyos elemento a
// elemento (gana el cambio más reciente; lo borrado queda borrado), y sube lo que tenga nuevo.


/** Tras cada cambio de aquí, se sincroniza a los pocos segundos (juntando varios cambios seguidos). */
function onLocalChange() {
  collab.schedule(); // y lo compartido con otras personas
  for (const s of SYNCERS) s.soon();
}

/** Junta los datos de dos ordenadores. */
function mergeDb(a, b) {
  const deleted = { ...(b.deleted || {}) };
  for (const [id, at] of Object.entries(a.deleted || {})) if (!deleted[id] || at > deleted[id]) deleted[id] = at;
  const out = { deleted };
  for (const c of COLLECTIONS) {
    const byId = new Map();
    for (const r of [...(a[c] || []), ...(b[c] || [])]) {
      const cur = byId.get(r.id);
      if (!cur || (r.updatedAt || '') > (cur.updatedAt || '')) byId.set(r.id, r);
    }
    // Borrado después de su último cambio: fuera. Cambiado después de borrarse: se queda.
    out[c] = [...byId.values()].filter((r) => !(deleted[r.id] && deleted[r.id] >= (r.updatedAt || '')));
    for (const r of out[c]) delete deleted[r.id];
  }
  // Una sola raíz: si cada ordenador empezó con su propia «General», se queda la más antigua.
  const roots = out.libraries.filter((l) => l.root).sort((x, y) => String(x.createdAt).localeCompare(String(y.createdAt)));
  const keep = roots[0];
  for (const extra of roots.slice(1)) {
    for (const v of out.videos) if (v.libraryId === extra.id) v.libraryId = keep.id;
    for (const c of extra.igCollections || []) {
      keep.igCollections ||= [];
      if (!keep.igCollections.some((k) => k.id === c.id)) keep.igCollections.push(c);
    }
    deleted[extra.id] = now();
  }
  out.libraries = out.libraries.filter((l) => !roots.slice(1).includes(l));
  // Referencias que apuntan a algo que ya no está.
  const libIds = new Set(out.libraries.map((l) => l.id));
  for (const v of out.videos) if (!libIds.has(v.libraryId) && keep) v.libraryId = keep.id;
  for (const l of out.libraries) if (l.parentId && !libIds.has(l.parentId)) l.parentId = null;
  // (Un dibujo puede estar sin su video: los que te comparten llegan sin él.)
  const exIds = new Set(out.exercises.map((e) => e.id));
  for (const r of out.routines) r.items = (r.items || []).filter((it) => exIds.has(it.exerciseId) || it.snap);
  out.routines.sort((x, y) => String(y.createdAt).localeCompare(String(x.createdAt)));
  return out;
}

/** Archivos (en uploads/) que usan los datos: videos, fotos, portadas y viñetas. */
function referencedFiles(data) {
  const s = new Set();
  for (const v of data.videos) {
    if (v.source?.file) s.add(v.source.file);
    if (v.poster) s.add(v.poster);
  }
  for (const e of data.exercises) for (const k of e.keyframes || []) for (const f of [k.img, k.origImg]) if (f) s.add(f);
  // Las copias guardadas en las rutinas (de dibujos ya borrados) y sus viñetas añadidas.
  for (const r of data.routines || []) for (const it of r.items || []) for (const k of [...(it.snap?.keyframes || []), ...(it.extra || [])]) for (const f of [k?.img, k?.origImg]) if (f) s.add(f);
  return s;
}

/**
 * Sincroniza los datos con un servicio (Google Drive, MEGA…). P: { connected, listFiles,
 * downloadText, downloadFile, uploadFile, deleteFile }. Si ya hay una vuelta en curso, se hace
 * otra justo después (una sola, aunque se pida varias veces).
 */
// Versión web (el navegador, p. ej. en el móvil): solo se bajan los datos y las imágenes; los
// videos se ven directamente desde Drive al abrirlos (ver /media/), sin llenar el aparato.
const WEB_LAZY = Boolean(globalThis.jrWeb);
const SMALL_FILE = 5 * 1024 * 1024;
const remoteFiles = new Map(); // nombre -> { id, size }: lo que hay en Drive (de la última vuelta)

const fmtBytes = (n) => (n >= 1024 ** 3 ? `${(n / 1024 ** 3).toFixed(1)} GB` : (n ? `${Math.max(0.1, n / 1024 ** 2).toFixed(1)} MB` : "0 MB")).replace('.', ',');

/**
 * Avisos (uno por párrafo) de lo que se quedó sin subir en la última vuelta; los datos sí se
 * sincronizaron. Se nombran los videos por su título si son pocos; si no, «N archivos».
 */
function notUploadedWarning(noRoom, failed, free) {
  const who = (list) => {
    const titles = list.map((x) => db.videos.find((v) => v.source?.file === x.f)?.title);
    return titles.length <= 3 && titles.every(Boolean) ? titles.map((t) => `«${t}»`).join(', ') : `${list.length} ${list.length === 1 ? 'archivo' : 'archivos'}`;
  };
  const out = [];
  if (noRoom.length) {
    const total = fmtBytes(noRoom.reduce((s, x) => s + x.size, 0));
    const left = fmtBytes(Number.isFinite(free) ? Math.max(0, free) : 0);
    out.push(noRoom.length === 1
      ? `${who(noRoom)} no cabe en tu Google Drive (${total}; quedan ${left} libres). Libera espacio en Google Drive (lo comparten Gmail y Google Fotos) y se subirá solo. Mientras, sigue guardado en este ordenador.`
      : `${who(noRoom)} no caben en tu Google Drive (${total}; quedan ${left} libres). Libera espacio en Google Drive (lo comparten Gmail y Google Fotos) y se subirán solos. Mientras, siguen guardados en este ordenador.`);
  }
  if (failed.length && failed.every((x) => x.rate)) {
    out.push(failed.length === 1
      ? `${who(failed)} se subirá más tarde: Google Drive está recibiendo demasiadas peticiones de tu cuenta. La app lo vuelve a intentar sola dentro de un rato.`
      : `${who(failed)} se subirán más tarde: Google Drive está recibiendo demasiadas peticiones de tu cuenta. La app lo vuelve a intentar sola dentro de un rato.`);
  } else if (failed.length) {
    const why = /[.!?»)]$/.test(failed[0].error) ? failed[0].error : failed[0].error + ".";
    out.push(failed.length === 1
      ? `${who(failed)} no se pudo subir ahora: ${why} Se vuelve a intentar solo.`
      : `${who(failed)} no se pudieron subir ahora: ${why} Se vuelve a intentar solo.`);
  }
  return out.length ? out : null;
}

// ---------- un mismo video en varias carpetas: un solo archivo ----------

// Huella (SHA-256 del archivo entero) de cada archivo, recordada mientras no cambie.
const hashes = new Map(); // nombre -> { size, mtimeMs, hash }
async function fileHash(name) {
  const p = path.join(UPLOAD_DIR, name);
  const st = await fsp.stat(p);
  const known = hashes.get(name);
  if (known && known.size === st.size && known.mtimeMs === st.mtimeMs) return known.hash;
  const h = crypto.createHash('sha256');
  for await (const chunk of fs.createReadStream(p)) h.update(chunk);
  const hash = h.digest('hex');
  hashes.set(name, { size: st.size, mtimeMs: st.mtimeMs, hash });
  return hash;
}

/**
 * Las copias de un video (en otra carpeta o clase) comparten su archivo: cada copia guarda lo suyo
 * (carpeta, nombre, tramos y tiempos en las clases, lo excluido, la carátula…), pero el video está
 * una sola vez aquí y en tu Drive. Esto junta las copias de antes, que tenían cada una su archivo
 * (o el mismo video bajado dos veces): solo si son idénticos byte a byte. El que sobra se borra
 * aquí, y de Drive en la limpieza de la sincronización. Devuelve cuántos videos cambian de archivo.
 */
let joining = null;
function joinDuplicateVideos(progress = () => {}) {
  if (WEB_LAZY || dataError) return Promise.resolve(0);
  joining ||= (async () => {
    // Archivo -> el video más antiguo que lo usa: así todos los ordenadores eligen el mismo.
    const firstUse = new Map();
    for (const v of db.videos) {
      for (const f of [remoteCopy(v) ? null : v.source?.file, v.poster]) {
        if (!f || !safeJoin(UPLOAD_DIR, f)) continue;
        const key = `${v.createdAt || ''}~${v.id}`;
        if (!firstUse.has(f) || key < firstUse.get(f)) firstUse.set(f, key);
      }
    }
    // Solo se calcula la huella de los que tienen el mismo tamaño que otro.
    const bySize = new Map();
    for (const f of firstUse.keys()) {
      let size = 0;
      try {
        size = fs.statSync(path.join(UPLOAD_DIR, f)).size;
      } catch {}
      if (size) bySize.set(size, [...(bySize.get(size) || []), f]);
    }
    const groups = [...bySize.values()].filter((g) => g.length > 1);
    const total = groups.reduce((s, g) => s + g.length, 0);
    let done = 0;
    const keepOf = new Map(); // archivo repetido -> el que se queda
    for (const g of groups) {
      const byHash = new Map();
      for (const f of g) {
        progress(done++, total);
        const h = await fileHash(f).catch(() => null);
        if (h) byHash.set(h, [...(byHash.get(h) || []), f]);
      }
      for (const same of byHash.values()) {
        if (same.length < 2) continue;
        same.sort((a, b) => firstUse.get(a).localeCompare(firstUse.get(b)) || a.localeCompare(b));
        for (const f of same.slice(1)) keepOf.set(f, same[0]);
      }
    }
    if (!keepOf.size) return 0;
    // (Mientras se calculaban las huellas pudo cambiar algo: se mira otra vez cada video.)
    const here = (f) => fs.existsSync(path.join(UPLOAD_DIR, f));
    const dropped = new Set();
    let joined = 0;
    for (const v of db.videos) {
      const fileTo = !remoteCopy(v) && keepOf.get(v.source?.file);
      const posterTo = keepOf.get(v.poster);
      const okFile = fileTo && here(fileTo);
      const okPoster = posterTo && here(posterTo);
      if (!okFile && !okPoster) continue;
      const before = structuredClone(v);
      if (okFile) {
        dropped.add(v.source.file);
        v.source.file = fileTo;
      }
      if (okPoster) {
        dropped.add(v.poster);
        v.poster = posterTo;
      }
      libraryHistory.acceptAutomatic('videos', before, v, ['source', 'poster']);
      joined++;
    }
    if (!joined) return 0;
    await saveDb();
    bumpData();
    const used = referencedFiles(db);
    for (const f of dropped) if (!used.has(f)) await removeUpload(f); // solo si ya no lo usa nada
    console.log(`Copias idénticas juntadas: ${joined} videos comparten ahora un solo archivo.`);
    return joined;
  })().finally(() => (joining = null));
  return joining;
}

// ---------- videos de YouTube bajados antes en 4K/1080p: a 720p ----------

/**
 * Los videos de YouTube se bajaban en la mejor calidad (a menudo 4K): ocupaban muchos GB aquí y
 * en Drive. Ahora se bajan a 720p, y los de antes se pasan a 720p (H.264 + AAC) aquí, de uno en
 * uno y con poca prioridad, para no frenar el ordenador. Al acabar cada uno, sus videos (y sus
 * copias en otras carpetas) usan el archivo nuevo; el grande se borra aquí, y de Drive en la
 * limpieza de la sincronización. Los tiempos de las clases y los dibujos no cambian: es el mismo
 * video, solo más pequeño. Necesita ffmpeg; sin él, no hace nada.
 */
const isYouTube = (url) => /^https?:\/\/([\w-]+\.)?(youtube\.com|youtu\.be)\//i.test(url || '');
const compact = { state: 'idle', done: 0, total: 0, current: null, percent: 0, saved: 0, error: null };
const compactChecked = new Map(); // archivo -> 'ok' (ya pequeño) | 'skip' (no se pudo): no se mira otra vez
let compactChild = null;
process.on('exit', () => compactChild?.kill());

async function probe(file) {
  const r = await run('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_type,codec_name,height:format=duration', '-of', 'json', file]);
  if (r.code !== 0) return null;
  try {
    const j = JSON.parse(r.out);
    const video = (j.streams || []).find((s) => s.codec_type === 'video');
    const audio = (j.streams || []).find((s) => s.codec_type === 'audio');
    return { height: video?.height || 0, audio: audio?.codec_name || null, duration: Number(j.format?.duration) || 0 };
  } catch {
    return null;
  }
}

/** Pasa un archivo a 720p. Devuelve la ruta del nuevo (en la carpeta temporal) o null. */
function encode720(src, info, dest, onPercent) {
  return new Promise((resolve) => {
    const args = ['-hide_banner', '-nostdin', '-y', '-i', src, '-map', '0:v:0', '-map', '0:a:0?',
      '-vf', `scale=-2:${MAX_H}`, '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23', '-pix_fmt', 'yuv420p',
      ...(info.audio === 'aac' ? ['-c:a', 'copy'] : ['-c:a', 'aac', '-b:a', '128k']),
      '-movflags', '+faststart', '-progress', 'pipe:1', '-nostats', dest];
    let child;
    try {
      child = spawn('ffmpeg', args, { windowsHide: true });
    } catch {
      return resolve(false);
    }
    compactChild = child;
    try {
      os.setPriority(child.pid, os.constants.priority.PRIORITY_LOW);
    } catch {}
    let buf = '';
    child.stdout.on('data', (d) => {
      buf += d;
      const m = [...buf.matchAll(/out_time_us=(\d+)/g)].pop();
      if (m && info.duration) onPercent(Math.min(99, Math.round(Number(m[1]) / 1e6 / info.duration * 100)));
      buf = buf.slice(-200);
    });
    child.stderr.on('data', () => {});
    child.on('error', () => resolve(false));
    child.on('close', (code) => {
      compactChild = null;
      resolve(code === 0);
    });
  });
}

let compacting = null;
function compactYouTubeVideos() {
  if (WEB_LAZY || dataError) return Promise.resolve(0);
  compacting ||= (async () => {
    if (!(await hasFfmpeg())) return 0;
    // Con la carpeta de datos compartida entre ordenadores, lo hace uno solo (el que esté solo).
    if (SHARED && (await othersOpen())) return 0;
    // Archivos de videos de YouTube que hay aquí (no los que viven en otra nube o en carpetas compartidas).
    const linked = new Set(db.videos.filter(remoteCopy).map((v) => v.source.file));
    const files = [...new Set(db.videos
      .filter((v) => isYouTube(v.source?.url) && v.source?.file && !remoteCopy(v) && v.source.mediaType !== 'image')
      .map((v) => v.source.file))]
      .filter((f) => !linked.has(f) && !compactChecked.has(f) && safeJoin(UPLOAD_DIR, f) && fs.existsSync(path.join(UPLOAD_DIR, f)));
    // Primero ver cuáles pasan de 720p.
    const big = [];
    for (const f of files) {
      const info = await probe(path.join(UPLOAD_DIR, f));
      if (!info) {
        compactChecked.set(f, 'skip');
        continue;
      }
      if (info.height > MAX_H) big.push({ f, info });
      else compactChecked.set(f, 'ok');
    }
    if (!big.length) return 0;
    Object.assign(compact, { state: 'working', done: 0, total: big.length, current: null, percent: 0, error: null });
    let changed = 0;
    for (const { f, info } of big) {
      const src = path.join(UPLOAD_DIR, f);
      const title = db.videos.find((v) => v.source?.file === f)?.title || null;
      Object.assign(compact, { current: title, percent: 0 });
      await fsp.mkdir(TEMP_DIR, { recursive: true });
      const name = newId() + '.mp4';
      const tmp = path.join(TEMP_DIR, 'compact-' + name);
      const ok = await encode720(src, info, tmp, (p) => (compact.percent = p));
      compact.done++;
      let oldSize = 0;
      let newSize = 0;
      try {
        oldSize = (await fsp.stat(src)).size;
        newSize = ok ? (await fsp.stat(tmp)).size : 0;
      } catch {}
      const out = ok && newSize ? await probe(tmp) : null;
      // Solo si de verdad es el mismo video (misma duración, con sonido si lo tenía) y ocupa menos.
      const good = out && out.height && out.height <= MAX_H && Math.abs(out.duration - info.duration) <= 1.5
        && (!info.audio || out.audio) && newSize < oldSize * 0.9;
      if (!good) {
        compactChecked.set(f, 'skip');
        await fsp.unlink(tmp).catch(() => {});
        if (!ok) console.warn('[720p] no se pudo convertir', f);
        continue;
      }
      // Mientras se convertía pudo cambiar algo (otro ordenador, o lo borraste): se mira otra vez.
      const users = db.videos.filter((v) => v.source?.file === f);
      if (!users.length || users.some(remoteCopy)) {
        await fsp.unlink(tmp).catch(() => {});
        continue;
      }
      await moveFile(tmp, path.join(UPLOAD_DIR, name));
      for (const v of users) {
        const before = structuredClone(v);
        v.source.file = name;
        libraryHistory.acceptAutomatic('videos', before, v, ['source']);
      }
      compactChecked.set(name, 'ok');
      await saveDb();
      bumpData();
      await removeUpload(f);
      compact.saved += oldSize - newSize;
      changed++;
      console.log(`[720p] «${title || f}»: ${fmtBytes(oldSize)} → ${fmtBytes(newSize)}`);
    }
    Object.assign(compact, { state: 'done', current: null, percent: 0 });
    return changed;
  })().catch((e) => {
    Object.assign(compact, { state: 'done', current: null, error: String(e.message || e) });
    console.error('[720p]', e.message);
    return 0;
  }).finally(() => (compacting = null));
  return compacting;
}

// Tras bajar un video (p. ej. el mismo link en otra carpeta), por si ya estaba igual en otra.
let joinTimer = null;
function joinSoon() {
  clearTimeout(joinTimer);
  joinTimer = setTimeout(() => joinDuplicateVideos().catch((e) => console.error('[copias]', e.message)), 5000);
}

function makeSyncer(tag, P) {
  const st = { state: 'off', last: null, error: null, warning: null, progress: null };
  let remoteVersion = null; // versión del db.json remoto que ya está juntada aquí
  let pushed = null; // los datos que se subieron la última vez
  let active = null; // la vuelta en curso
  let fails = 0; // vueltas seguidas que fallaron (en el móvil, la red se corta a menudo un momento)
  let queued = null; // la siguiente, si se pidió otra mientras tanto
  let timer = null;
  function sync() {
    if (!P.connected() || dataError) return Promise.resolve();
    if (!active) {
      active = run().finally(() => (active = null));
      return active;
    }
    queued ||= active.then(() => {
      queued = null;
      return sync();
    });
    return queued;
  }
  /** Tras cada cambio de aquí, a los pocos segundos (juntando varios cambios seguidos). */
  function soon() {
    if (!P.connected()) return;
    clearTimeout(timer);
    timer = setTimeout(() => sync().catch(() => {}), 4000);
  }
  function reset() {
    Object.assign(st, { state: 'off', error: null, warning: null, progress: null });
    remoteVersion = null;
    pushed = null;
  }
  const info = () => ({ ...st, state: P.connected() ? st.state : 'off' });
  async function run() {
    const was = st.state;
    st.state = 'syncing';
    try {
      const files = await P.listFiles();
      const remoteDb = files.get('db.json');

      // 1) Traer y juntar lo que cambió en otros ordenadores.
      if (remoteDb && remoteDb.version !== remoteVersion) {
        const remote = JSON.parse(await P.downloadText(remoteDb.id));
        await saveChain.catch(() => {});
        const before = JSON.stringify(db);
        const merged = mergeDb(db, remote);
        remoteVersion = remoteDb.version;
        if (JSON.stringify(merged) !== before) {
          db = merged;
          rememberSaved(db);
          await saveDb();
          bumpData();
          console.log(`[${tag}] cambios de otros ordenadores juntados`);
        }
      }

      // Copias idénticas de un mismo video: un solo archivo (antes de decidir qué subir).
      await joinDuplicateVideos((done, total) => (st.progress = { done, total, what: 'Comparando videos' }))
        .catch((e) => console.error('[copias]', e.message));
      st.progress = null;

      // En la web: quitar los «no se pudo descargar» de videos que ahora se ven desde Drive.
      if (WEB_LAZY && tag === 'google') {
        let fixed = false;
        for (const v of db.videos) {
          if (!v.source?.fetchError || !streamable(v)) continue;
          const before = structuredClone(v);
          delete v.source.fetchError;
          libraryHistory.acceptAutomatic('videos', before, v, ['source']);
          fixed = true;
        }
        if (fixed) {
          await saveDb();
          bumpData();
        }
      }

      // 2) Archivos: subir a Drive los que faltan allí y bajar los que faltan aquí. Los videos de
      // carpetas compartidas ya están en un Drive con su enlace: no se guardan otra vez aquí.
      const refs = referencedFiles(db);
      // Tampoco lo importado desde tu cuenta de MEGA o de tu Google Drive: ya está en esa nube, y
    // cada ordenador lo baja de allí (así no ocupa espacio dos veces).
    const linked = new Set(db.videos.filter(remoteCopy).map((v) => v.source.file));
      const here = (f) => fs.existsSync(path.join(UPLOAD_DIR, f));
      const sizeOf = (f) => {
        try {
          return fs.statSync(path.join(UPLOAD_DIR, f)).size || 0;
        } catch {
          return 0;
        }
      };
      // Primero lo pequeño (fotos y viñetas), los videos grandes al final.
      const toUp = [...refs].filter((f) => !linked.has(f) && !files.has(f) && here(f)).map((f) => ({ f, size: sizeOf(f) })).sort((a, b) => a.size - b.size);
      if (tag === 'google') {
        remoteFiles.clear();
        for (const [name, f] of files) remoteFiles.set(name, f);
      }
      const toDown = [...refs].filter((f) => files.has(f) && !here(f) && !(WEB_LAZY && Number(files.get(f).size) > SMALL_FILE));
      const total = toUp.length + toDown.length;
      let done = 0;
      // Lo que no cabe en la nube se deja aquí (y se avisa) en vez de intentarlo en cada vuelta: un
      // archivo que no se puede subir ya no frena a los demás ni a los datos.
      let free = toUp.length && P.freeSpace ? await P.freeSpace().catch(() => Infinity) : Infinity;
      const noRoom = [];
      const failed = [];
      for (const { f, size } of toUp) {
        st.progress = { done, total, what: 'Subiendo' };
        done++;
        if (size > free) {
          noRoom.push({ f, size });
          continue;
        }
        const full = path.join(UPLOAD_DIR, f);
        try {
          // En el ordenador se manda leyendo del disco (un video de varios GB no se carga en memoria).
          const r = await P.uploadFile(f, tag === 'google' && !WEB_LAZY ? { path: full } : await fsp.readFile(full));
          files.set(f, { id: r.id, modifiedTime: now() });
          free -= size;
        } catch (e) {
          if (e.auth) throw e;
          console.error(`[${tag}] no se pudo subir ${f}:`, e.message);
          if (e.full) {
            noRoom.push({ f, size });
            free = 0;
            continue;
          }
          failed.push({ f, size, error: e.message, rate: Boolean(e.rateLimited) });
          if (e.rateLimited) break; // Google pide calma: el resto, en la próxima vuelta
        }
      }
      for (const f of toDown) {
        st.progress = { done, total, what: 'Bajando' };
        await P.downloadFile(files.get(f).id, path.join(UPLOAD_DIR, f));
        done++;
      }
      if (toDown.length) bumpData(); // ya se pueden ver los videos y fotos nuevos

      // 3) Subir los datos si aquí hay algo que Drive no tiene. (Si otro ordenador subió los suyos
      // justo a la vez, en su próxima vuelta junta estos con los suyos: nada se pierde.)
      const json = JSON.stringify(db);
      if (json !== pushed || !remoteDb) {
        const up = await P.uploadFile('db.json', Buffer.from(json), { id: remoteDb?.id, type: 'application/json' });
        remoteVersion = up.version ?? remoteVersion;
        pushed = json;
      }

      // 4) Limpieza (con margen de una hora, por si otro ordenador está subiendo lo suyo):
      // en Drive, archivos que ya no usa nadie; aquí, los de cosas borradas en otro ordenador.
      const hourAgo = Date.now() - 3600e3;
      for (const [name, f] of files) {
        if (name !== 'db.json' && (!refs.has(name) || linked.has(name)) && Date.parse(f.modifiedTime) < hourAgo) await P.deleteFile(f.id).catch(() => {});
      }
      for (const name of await fsp.readdir(UPLOAD_DIR).catch(() => [])) {
        if (refs.has(name)) continue;
        const st = await fsp.stat(path.join(UPLOAD_DIR, name)).catch(() => null);
        if (st?.isFile() && st.mtimeMs < hourAgo) await fsp.unlink(path.join(UPLOAD_DIR, name)).catch(() => {});
      }

      st.state = 'idle';
      st.error = null;
      st.warning = notUploadedWarning(noRoom, failed, free);
      st.last = now();
      st.progress = null;
      fails = 0;
    } catch (e) {
      // Un corte suelto (el móvil se duerme, cambia de wifi a datos…) no es un fallo: se reintenta en
      // la próxima vuelta sin avisar. Solo se avisa si falla varias veces seguidas o hay que volver a entrar.
      fails++;
      st.progress = null;
      st.error = e.message;
      st.state = e.auth || fails >= 3 ? 'error' : was === 'error' ? 'error' : 'idle';
      console.error(`[${tag}]`, e.message);
    }
}
  return { st, sync, soon, reset, info };
}

const gs = makeSyncer('google', google);
const ms = makeSyncer('mega', { ...mega, connected: mega.syncOn });
const SYNCERS = [gs, ms];
const gsync = gs.st;
const syncGoogle = gs.sync;

const googleInfo = () => ({ ...google.status(), ...gs.info(), compact: { ...compact } });
const megaInfo = () => ({ ...mega.status(), ...ms.info() });
const updateInfo = () => (DESKTOP ? { desktop: true, current: DESKTOP.version, ...DESKTOP.update } : { desktop: false });

// ---------- compartir con otras personas (Firebase) ----------

const collab = createCollab({
  localDir: LOCAL_DIR,
  uploadDir: UPLOAD_DIR,
  getDb: () => db,
  onAutomaticChange: (kind, before, after, fields) => libraryHistory.acceptAutomatic(kind, before, after, fields),
  saveDb,
  markSaved: (r) => savedSnap.set(r.id, recordKey(r)), // llegó de fuera: no es un cambio de aquí
  onData: bumpData,
});

/** Video compartido cuyo archivo aún no está aquí: para el navegador, «por descargar» (de Drive). */
// Su archivo vive en otra nube (Drive compartido, o importado de tu cuenta de MEGA / Google Drive):
// no se sincroniza, y cada ordenador lo baja de allí cuando le falta.
const fromAccount = (v) => Boolean(v.source?.ref?.auth && v.source.platform === 'cloud');
// Un archivo vacío (0 bytes) cuenta como que no está: se vuelve a bajar.
const hasUpload = (name) => {
  try {
    return fs.statSync(path.join(UPLOAD_DIR, name)).size > 0;
  } catch {
    return false;
  }
};
const remoteCopy = (v) => Boolean(v.source?.drive || fromAccount(v));
// En la web, los que están en tu Google Drive no se bajan: se ven desde allí (ver /media/).
const driveIdOf = (v) => v.source?.drive || (fromAccount(v) && v.source.ref.cloud !== 'mega' ? v.source.ref.id : null);
const streamable = (v) => Boolean(globalThis.jrWeb && google.connected() && driveIdOf(v));
const forClient = (v) => {
  if (!v.source?.file || hasUpload(v.source.file) || streamable(v)) return v;
  if (remoteCopy(v)) return { ...v, source: { ...v.source, file: null } };
  // Subido en otro ordenador y aún sin copia en Drive: hay que esperar a que lo comparta.
  if (v.source.kind === 'upload') return { ...v, source: { ...v.source, file: null, waiting: true } };
  return v;
};

/** Baja el archivo de un video compartido (de Drive, con su enlace) con el mismo nombre. */
async function fetchShared(v0) {
  try {
    const dest = path.join(UPLOAD_DIR, v0.source.file);
    if (v0.source.drive) {
      try {
        await google.downloadShared(v0.source.drive, dest);
      } catch (e) {
        // La copia de Drive ya no está (se borró): si el video vino de una red social, se baja
        // otra vez del original, con el mismo nombre de archivo.
        if (!v0.source.url || v0.source.platform === 'cloud') throw e;
        const got = await downloadSource(v0.source);
        await fsp.rename(path.join(UPLOAD_DIR, got.file), dest);
        const v = db.videos.find((x) => x.id === v0.id);
        if (v?.source.fetchError) {
          const before = structuredClone(v);
          delete v.source.fetchError;
          libraryHistory.acceptAutomatic('videos', before, v, ['source', 'poster', 'title']);
          await saveDb();
        }
      }
    } else if (v0.source.ref.cloud === 'mega') await mega.downloadFile(v0.source.ref.id, dest);
    else await google.downloadFile(v0.source.ref.id, dest);
  } catch (e) {
    const v = db.videos.find((x) => x.id === v0.id);
    if (v) {
      const before = structuredClone(v);
      v.source.fetchError = String(e.message || e).slice(0, 300);
      libraryHistory.acceptAutomatic('videos', before, v, ['source', 'poster', 'title']);
      await saveDb();
    }
    throw e;
  }
  bumpData();
}

if (!dataError) {
  if (fs.existsSync(DB_FILE)) {
    // Ya, antes de la primera petición: si no, al arrancar parecería que otro ordenador lo cambió.
    try {
      const s = fs.statSync(DB_FILE);
      diskStamp = `${s.mtimeMs}:${s.size}`;
    } catch {
      stampOf().then((x) => (diskStamp = x));
    }
  }
  else saveDb();
  setInterval(() => syncFromDisk().catch(() => {}), 3000);
  beat();
  setInterval(beat, 20000);
  // Con la cuenta de Google: al arrancar, y cada 45 s para traer lo de otros ordenadores.
  setTimeout(() => syncGoogle().catch(() => {}), 1500);
  setInterval(() => syncGoogle().catch(() => {}), 45000);
  // Con MEGA (si está activado guardar ahí tus datos): igual, cada 60 s.
  setTimeout(() => ms.sync().catch(() => {}), 2500);
  setInterval(() => ms.sync().catch(() => {}), 60000);
  // Lo compartido: al arrancar y cada 2 minutos (para ver lo que añaden los demás y lo nuevo que te compartan).
  setTimeout(() => collab.sync().catch(() => {}), 3000);
  // Copias idénticas de un mismo video: un solo archivo (también sin cuenta de Google).
  setTimeout(() => joinDuplicateVideos().catch((e) => console.error('[copias]', e.message)), 20000);
  // Videos de YouTube bajados antes en 4K/1080p: a 720p (después de juntar las copias).
  setTimeout(() => joinDuplicateVideos().catch(() => {}).then(compactYouTubeVideos), Number(process.env.JR_COMPACT_AFTER) || 60000);
  setInterval(() => collab.sync().catch(() => {}), Number(process.env.JR_COLLAB_EVERY) || 120000);
}
// Al cerrar, se quita la señal de «abierta» para que los demás no avisen en falso.
const leave = (code = 0) => {
  try {
    fs.unlinkSync(presenceFile);
  } catch {
    /* no estaba */
  }
  if (code === RESTART_CODE && DESKTOP) return DESKTOP.restart(); // sin el lanzador .bat: se reabre ella
  process.exit(code);
};
process.on('SIGINT', () => leave(0));
process.on('SIGTERM', () => leave(0));

function detectPlatform(url) {
  const u = url.toLowerCase();
  if (u.includes('instagram.com')) return 'instagram';
  if (u.includes('youtube.com') || u.includes('youtu.be')) return 'youtube';
  if (u.includes('tiktok.com')) return 'tiktok';
  if (u.includes('vimeo.com')) return 'vimeo';
  if (u.includes('open.spotify.com') || u.startsWith('spotify:')) return 'spotify';
  if (social.netOf(u) === 'x') return 'x';
  return 'web';
}

/**
 * Lo que Spotify dice de un link sin cuenta (su oEmbed es público): { ok, title }. Las listas
 * personales (Daily Mix, Daylist, Blend… con id 37i9dQZF1F…) y las privadas dan 404: solo las ve
 * su dueño, y su reproductor incrustado sale «Page not found». ok: null si no se pudo preguntar.
 */
async function spotifyInfo(url) {
  try {
    const r = await fetch(`https://open.spotify.com/oembed?url=${encodeURIComponent(url)}`, { signal: AbortSignal.timeout(8000) });
    if (r.status === 404 || r.status === 400) return { ok: false, title: null };
    if (!r.ok) return { ok: null, title: null };
    const j = await r.json();
    const thumb = /^https:\/\//i.test(String(j.thumbnail_url || '')) ? String(j.thumbnail_url).slice(0, 500) : null; // su carátula
    return { ok: true, title: j.title ? String(j.title).slice(0, 200) : null, thumb, duration: await spotifyDuration(url) };
  } catch {
    return { ok: null, title: null };
  }
}

/**
 * Cuánto dura, en segundos: una canción, o la suma de las canciones de un álbum o una lista
 * (de su reproductor incrustado, que es público; trae cada canción con su duración en ms).
 */
async function spotifyDuration(url) {
  const m = String(url).match(/open\.spotify\.com\/(?:intl-[a-z-]+\/)?(track|album|playlist|episode)\/([A-Za-z0-9]+)/i);
  if (!m) return null;
  try {
    const r = await fetch(`https://open.spotify.com/embed/${m[1].toLowerCase()}/${m[2]}`, { signal: AbortSignal.timeout(10000), headers: { 'User-Agent': 'Mozilla/5.0' } });
    if (!r.ok) return null;
    const ms = [...(await r.text()).matchAll(/"duration":(\d+)/g)].map((x) => +x[1]).filter((x) => x > 0);
    if (!ms.length) return null;
    return Math.round((m[1].toLowerCase() === 'track' || m[1].toLowerCase() === 'episode' ? Math.max(...ms) : ms.reduce((a, b) => a + b, 0)) / 100) / 10;
  } catch {
    return null;
  }
}
const spotifyTitle = async (url) => (await spotifyInfo(url)).title;

function titleFromUrl(url) {
  const m = url.match(/instagram\.com\/(?:[^/]+\/)?(?:p|reel|reels|tv)\/([A-Za-z0-9_-]+)/i);
  if (m) return `Instagram ${m[1]}`;
  try {
    const u = new URL(url);
    const v = u.searchParams.get('v');
    if (v) return `YouTube ${v}`;
    return u.hostname.replace(/^www\./, '') + u.pathname.replace(/\/$/, '');
  } catch {
    return url;
  }
}

const isPlaylist = (url) => /youtube\.com\/playlist\?/i.test(url);
const isIgCollection = (url) => /instagram\.com\/[^/]+\/saved\//i.test(url);

// Lo que copia el marcador «Diva Routine» en instagram.com (public/js/ig-marker.js): los posts
// de una colección con el enlace directo de cada video. Solo se aceptan enlaces de Instagram.
const IG_BUNDLE = 'DIVA-ROUTINE-IG:';
const IG_POST = /^https:\/\/www\.instagram\.com\/(p|reel)\/[A-Za-z0-9_-]+\/$/;
function readIgBundle(raw) {
  let data;
  try {
    data = JSON.parse(Buffer.from(raw.slice(IG_BUNDLE.length), 'base64').toString('utf8'));
  } catch {
    throw fail(400, 'El texto copiado con el marcador está incompleto. Vuelve a pulsar «Copiar» en instagram.com y pégalo otra vez.');
  }
  const id = String(data?.id || '');
  if (data?.v !== 1 || !/^(\d+|ALL_MEDIA_AUTO_COLLECTION)$/.test(id) || !Array.isArray(data.items)) {
    throw fail(400, 'El texto copiado con el marcador no es válido. Vuelve a copiarlo en instagram.com.');
  }
  const entries = [];
  for (const it of data.items.slice(0, 5000)) {
    if (!IG_POST.test(String(it?.url)) || !/^\d+$/.test(String(it.pk))) continue;
    const index = Number.isInteger(it.index) ? it.index : null;
    const code = it.url.split('/')[4];
    entries.push({
      url: it.url,
      title: String(it.title || `Instagram ${code}`).slice(0, 120),
      igPk: String(it.pk),
      igIndex: index,
      key: ig.postKey(code, index),
      thumb: ig.isIgCdn(it.thumb) ? it.thumb : null,
      direct: ig.isIgCdn(it.media) ? it.media : null,
      directKind: it.kind === 'image' ? 'image' : 'video',
    });
  }
  if (!entries.length) throw fail(400, 'No hay publicaciones en lo copiado con el marcador.');
  const name = String(data.name || 'Instagram').replace(/\s+/g, ' ').trim().slice(0, 60) || 'Instagram';
  return { id, name: id === ig.ALL_SAVED ? 'Guardados de Instagram' : name, entries };
}

// ---------- utilidades HTTP ----------

function send(res, status, body, headers = {}) {
  const isJson = typeof body !== 'string' && !Buffer.isBuffer(body);
  res.writeHead(status, {
    'Content-Type': isJson ? MIME['.json'] : 'text/plain; charset=utf-8',
    'Cache-Control': 'no-store',
    ...headers,
  });
  res.end(isJson ? JSON.stringify(body) : body);
}

async function readJson(req, limit = 10 * 1024 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw fail(413, 'Cuerpo demasiado grande');
    chunks.push(chunk);
  }
  if (!size) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw fail(400, 'JSON inválido');
  }
}

function safeJoin(base, rel) {
  const target = path.resolve(base, '.' + path.sep + rel);
  if (target !== base && !target.startsWith(base + path.sep)) return null;
  return target;
}

// Sirve archivos con soporte de Range (necesario para poder saltar en los videos).
async function serveFile(req, res, filePath) {
  let stat;
  try {
    stat = await fsp.stat(filePath);
    if (!stat.isFile()) throw new Error();
  } catch {
    return send(res, 404, 'No encontrado');
  }
  const type = MIME[path.extname(filePath).toLowerCase()] || 'application/octet-stream';
  // La app siempre se vuelve a pedir (si no, el navegador puede usar una versión vieja);
  // los archivos subidos tienen nombre único y no cambian.
  const cache = filePath.startsWith(UPLOAD_DIR + path.sep) ? 'private, max-age=31536000, immutable' : 'no-store';
  res.setHeader('Cache-Control', cache);
  const range = req.headers.range;
  if (range) {
    const m = /bytes=(\d*)-(\d*)/.exec(range);
    let start = m && m[1] ? parseInt(m[1], 10) : 0;
    let end = m && m[2] ? parseInt(m[2], 10) : stat.size - 1;
    if (m && !m[1] && m[2]) {
      start = stat.size - parseInt(m[2], 10);
      end = stat.size - 1;
    }
    if (start >= stat.size || start > end) {
      res.writeHead(416, { 'Content-Range': `bytes */${stat.size}` });
      return res.end();
    }
    end = Math.min(end, stat.size - 1);
    res.writeHead(206, {
      'Content-Type': type,
      'Content-Length': end - start + 1,
      'Content-Range': `bytes ${start}-${end}/${stat.size}`,
      'Accept-Ranges': 'bytes',
    });
    fs.createReadStream(filePath, { start, end }).pipe(res);
    return;
  }
  res.writeHead(200, { 'Content-Type': type, 'Content-Length': stat.size, 'Accept-Ranges': 'bytes' });
  if (req.method === 'HEAD') return res.end();
  fs.createReadStream(filePath).pipe(res);
}

// Versión de la app = última modificación de los archivos de public/ (para avisar de recargar).
async function appVersion() {
  if (process.env.JR_WEB_VERSION) return process.env.JR_WEB_VERSION; // versión web: no hay carpeta public/ en disco
  let latest = 0;
  const walk = async (dir) => {
    for (const ent of await fsp.readdir(dir, { withFileTypes: true })) {
      const p = path.join(dir, ent.name);
      if (ent.isDirectory()) await walk(p);
      else latest = Math.max(latest, (await fsp.stat(p)).mtimeMs);
    }
  };
  await walk(PUBLIC_DIR);
  return String(Math.round(latest));
}

// Cambia lo que hay por un backup. No se toca nada hasta que el archivo llega entero y está bien;
// lo de ahora queda en «antes-de-restaurar» (y sustituye al de la vez anterior).
const moveDir = async (from, to) => {
  for (let i = 1; ; i++) {
    try {
      return await fsp.rename(from, to);
    } catch (e) {
      if (e.code === 'ENOENT') return;
      if (i >= 6) throw e;
      await new Promise((r) => setTimeout(r, 300)); // el antivirus o un video abierto lo sueltan enseguida
    }
  }
};
let restoring = false;
async function restoreBackup(req) {
  if (dataError) throw fail(503, dataError);
  if (restoring) throw fail(409, 'Ya se está restaurando un backup.');
  restoring = true;
  const stage = path.join(DATA_DIR, `.restaurando-${newId()}`);
  const prev = path.join(DATA_DIR, 'antes-de-restaurar');
  try {
    await backup.readArchive(req, stage);
    await saveChain.catch(() => {});
    await fsp.rm(prev, { recursive: true, force: true });
    await fsp.mkdir(prev);
    await moveDir(DB_FILE, path.join(prev, 'db.json'));
    await moveDir(UPLOAD_DIR, path.join(prev, 'uploads'));
    try {
      await moveDir(path.join(stage, 'uploads'), UPLOAD_DIR);
      await moveDir(path.join(stage, 'db.json'), DB_FILE);
    } catch (e) {
      await fsp.rm(UPLOAD_DIR, { recursive: true, force: true });
      await moveDir(path.join(prev, 'uploads'), UPLOAD_DIR);
      await moveDir(path.join(prev, 'db.json'), DB_FILE);
      throw fail(500, `No se pudo restaurar (${e.code || e.message}): tus datos siguen como estaban. Cierra los videos abiertos y prueba otra vez.`);
    }
    db = loadDb();
    rememberSaved(db);
    diskStamp = await stampOf();
    bumpData();
    return { kept: prev };
  } finally {
    restoring = false;
    await fsp.rm(stage, { recursive: true, force: true }).catch(() => {});
  }
}

// Guarda el cuerpo de la petición (archivo crudo) en data/uploads.
async function receiveUpload(req) {
  const original = decodeURIComponent(req.headers['x-filename'] || 'archivo');
  const ext = path.extname(original).toLowerCase();
  if (!VIDEO_EXT.has(ext) && !IMAGE_EXT.has(ext) && !AUDIO_EXT.has(ext)) throw fail(415, `Formato no soportado: ${ext || '(sin extensión)'}`);
  const fileName = newId() + ext;
  const dest = path.join(UPLOAD_DIR, fileName);
  await new Promise((resolve, reject) => {
    const out = fs.createWriteStream(dest);
    req.pipe(out);
    out.on('finish', resolve);
    out.on('error', reject);
    req.on('error', reject);
  });
  return { file: fileName, original, mediaType: VIDEO_EXT.has(ext) ? 'video' : AUDIO_EXT.has(ext) ? 'audio' : 'image' };
}

/**
 * Borra un archivo de la carpeta de la app, salvo que otro video lo siga usando: las copias de un
 * video que ya está en Drive comparten el mismo archivo (y antes, al borrar o cambiar una copia, las
 * demás se quedaban «Sin archivo»). except: el video que lo está dejando de usar.
 */
async function removeUpload(fileName, except = null) {
  if (!fileName) return;
  if (db.videos.some((x) => x !== except && (x.source?.file === fileName || x.poster === fileName))) return;
  if (libraryHistory.active()) return holdUpload(fileName);
  const p = safeJoin(UPLOAD_DIR, fileName);
  if (p) await fsp.unlink(p).catch(() => {});
}

// Viñetas de dibujos borrados: se guardan aquí para poder deshacer, y desaparecen al cerrar la app.
const TEMP_DIR = path.join(LOCAL_DIR, 'temporal');
// En Windows, un archivo que aún se está usando (una descarga a medias, ffmpeg) impide borrar la
// carpeta (ENOTEMPTY/EBUSY). No es grave: se reintenta un poco y, si no, se borra la próxima vez.
// Nunca debe tumbar la app (antes salía «A JavaScript error occurred in the main process» al cerrar).
const clearTemp = () => {
  try { fs.rmSync(TEMP_DIR, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); } catch {}
};
clearTemp();
process.on('exit', clearTemp);

async function moveFile(from, to) {
  await fsp.rename(from, to).catch(async () => {
    await fsp.copyFile(from, to);
    await fsp.unlink(from);
  });
}

const heldUploads = new Set();
function holdUpload(fileName) {
  const task = retainUpload(fileName);
  heldUploads.add(task);
  task.then(() => heldUploads.delete(task), () => heldUploads.delete(task));
  return task;
}
async function retainUpload(fileName) {
  const from = fileName && safeJoin(UPLOAD_DIR, fileName);
  if (!from) return;
  await fsp.mkdir(TEMP_DIR, { recursive: true });
  await moveFile(from, path.join(TEMP_DIR, path.basename(fileName))).catch(() => {});
}

// ---------- yt-dlp (descarga de YouTube, Instagram, TikTok…) ----------

function run(cmd, args) {
  return new Promise((resolve) => {
    let out = '';
    let err = '';
    let child;
    try {
      child = spawn(cmd, args, { windowsHide: true });
    } catch (e) {
      return resolve({ code: -1, out: '', err: String(e) });
    }
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (err += d));
    child.on('error', (e) => resolve({ code: -1, out, err: String(e) }));
    child.on('close', (code) => resolve({ code, out, err }));
  });
}

// yt-dlp propio de la app: si el ordenador no lo tiene instalado, la app se baja la versión
// oficial (un solo archivo) a su carpeta local la primera vez que hace falta. Así descarga
// en cualquier ordenador sin instalar nada a mano.
const YTDLP_ASSET = { win32: 'yt-dlp.exe', darwin: 'yt-dlp_macos', linux: 'yt-dlp_linux' }[process.platform];
const OWN_YTDLP = YTDLP_ASSET ? path.join(LOCAL_DIR, 'tools', YTDLP_ASSET) : null;
let ytdlpCmd; // cache: [cmd, prefixArgs] o null
let ytdlpFetch = null; // la bajada en curso (todas las descargas esperan a la misma)
/** Hay yt-dlp, o la app puede bajárselo cuando haga falta. */
const ytdlpAvailable = async () => Boolean(await findYtDlp()) || Boolean(OWN_YTDLP);
async function fetchOwnYtDlp() {
  const url = `https://github.com/yt-dlp/yt-dlp/releases/latest/download/${YTDLP_ASSET}`;
  const res = await fetch(url, { redirect: 'follow' });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length < 1_000_000) throw new Error('archivo incompleto');
  await fsp.mkdir(path.dirname(OWN_YTDLP), { recursive: true });
  const part = OWN_YTDLP + '.part';
  await fsp.writeFile(part, buf);
  if (process.platform !== 'win32') await fsp.chmod(part, 0o755);
  await fsp.rename(part, OWN_YTDLP);
  console.log('yt-dlp descargado en', OWN_YTDLP);
}
/** El yt-dlp propio está desfasado si tiene más de una semana: YouTube cambia a menudo. */
let ytdlpRefresh = null; // una vez por arranque; las descargas esperan a que acabe
const refreshOwnYtDlp = () => (ytdlpRefresh ||= refreshNow());
async function refreshNow() {
  try {
    const st = await fsp.stat(OWN_YTDLP);
    if (Date.now() - st.mtimeMs < 7 * 864e5) return;
    const r = await run(OWN_YTDLP, ['-U']);
    if (r.code === 0) await fsp.utimes(OWN_YTDLP, new Date(), new Date()).catch(() => {});
  } catch { /* sin conexión: se usa el que hay */ }
}
async function findYtDlp() {
  if (ytdlpCmd !== undefined) return ytdlpCmd;
  const candidates = [
    ...(OWN_YTDLP && fs.existsSync(OWN_YTDLP) ? [[OWN_YTDLP, []]] : []),
    ['yt-dlp', []],
    ['python', ['-m', 'yt_dlp']],
    ['py', ['-m', 'yt_dlp']],
    ['python3', ['-m', 'yt_dlp']],
  ];
  for (const [cmd, pre] of candidates) {
    const r = await run(cmd, [...pre, '--version']);
    if (r.code === 0) return (ytdlpCmd = [cmd, pre]);
  }
  return (ytdlpCmd = null);
}

const extraArgs = () => (process.env.YTDLP_ARGS ? process.env.YTDLP_ARGS.split(' ').filter(Boolean) : []);

async function ytdlp() {
  let tool = await findYtDlp();
  if (!tool && OWN_YTDLP) {
    // Primera vez en este ordenador: se baja yt-dlp (una sola vez, aunque haya varias descargas en cola).
    ytdlpFetch ||= fetchOwnYtDlp().finally(() => (ytdlpFetch = null));
    try {
      await ytdlpFetch;
    } catch (e) {
      console.warn('No se pudo bajar yt-dlp:', e.message);
    }
    ytdlpCmd = undefined;
    tool = await findYtDlp();
  }
  if (!tool) throw fail(501, 'No se pudo preparar el descargador de YouTube e Instagram (yt-dlp). Comprueba la conexión a internet y vuelve a intentarlo. Mientras, puedes subir el archivo.');
  if (tool[0] === OWN_YTDLP) await refreshOwnYtDlp();
  return tool;
}

/** ffmpeg (para juntar imagen y sonido de YouTube en 720p), si el ordenador lo tiene. */
let ffmpegOk;
const hasFfmpeg = async () => (ffmpegOk ??= (await run('ffmpeg', ['-version']).catch(() => ({ code: 1 }))).code === 0);
/**
 * Qué formato pedir. Siempre con sonido: YouTube da a menudo la imagen y el sonido por separado
 * y, sin ffmpeg para juntarlos, antes podía quedarse un MP4 solo de imagen (sin sonido).
 * Como mucho 720p: para aprender una coreografía basta, y un 1080p o 4K ocupa de 2 a 8 veces
 * más (en el disco y en Google Drive). Se prefiere H.264, que se reproduce en cualquier
 * móvil o navegador; si no hay, el formato más pequeño de los que quedan.
 */
const MAX_H = 720;
const formatArgs = async () => ((await hasFfmpeg())
  ? ['-f', [
      `bv*[height<=${MAX_H}][ext=mp4][vcodec^=avc1]+ba[ext=m4a]`,
      `bv*[height<=${MAX_H}][ext=mp4]+ba[ext=m4a]`,
      `b[height<=${MAX_H}][ext=mp4][acodec!=none]`,
      `bv*[height<=${MAX_H}]+ba`,
      `b[height<=${MAX_H}]`,
      'wv*[ext=mp4]+ba[ext=m4a]/wv*+ba/w',
    ].join('/'), '--merge-output-format', 'mp4']
  : ['-f', `b[height<=${MAX_H}][ext=mp4][acodec!=none][vcodec!=none]/b[height<=${MAX_H}][acodec!=none][vcodec!=none]/w[acodec!=none][vcodec!=none]/w`]);

/** Descarga un video. Devuelve { file, title }. */
async function downloadWithYtDlp(url, more = []) {
  const tool = await ytdlp();
  const base = newId();
  const args = [
    ...tool[1],
    '--no-playlist',
    ...(await formatArgs()),
    '-o', path.join(UPLOAD_DIR, base + '.%(ext)s'),
    '--no-simulate', '--print', 'title',
    ...more,
    ...extraArgs(),
    url,
  ];
  const r = await run(tool[0], args);
  const produced = (await fsp.readdir(UPLOAD_DIR)).find((f) => f.startsWith(base + '.') && !f.endsWith('.part'));
  if (r.code !== 0 || !produced) {
    if (/instagram\.com/i.test(url) && /login|empty media response|cookies/i.test(r.err)) {
      throw fail(502, more.length
        ? 'Instagram no deja descargar este post ni con tu sesión. Descárgalo desde el móvil y súbelo con «Subir archivo».'
        : 'Instagram pide iniciar sesión para descargar este post: conecta tu cuenta de Instagram (en la Biblioteca) o súbelo con «Subir archivo».');
    }
    // Web que el descargador no conoce (p. ej. apps de clases de pago): un aviso claro, sin el error técnico.
    if (/Unsupported URL/i.test(r.err)) throw fail(422, 'Esta web no deja descargar sus videos. Sí se pueden descargar enlaces de YouTube, Instagram, TikTok, Vimeo o Facebook, entre otros. Si tienes el archivo, súbelo con «Subir el archivo».');
    const line = r.err.split('\n').filter((l) => /ERROR/.test(l)).slice(-1).join('');
    throw fail(502, 'No se pudo descargar el video. Puedes subir el archivo a mano.' + (line ? '\n' + line.slice(0, 200) : ''));
  }
  return { file: produced, title: r.out.split('\n').map((s) => s.trim()).find(Boolean) || null };
}

/**
 * Descarga el archivo de un video con link. Instagram, si tu cuenta está conectada, va
 * directo con tu sesión (y si falla, yt-dlp con tus cookies); lo demás, con yt-dlp.
 * Devuelve { file, mediaType, title }.
 */
async function downloadSource(source) {
  // Google Drive, Dropbox, OneDrive, MEGA: el archivo compartido, tal cual. De tu propio Drive
  // (cuenta conectada), con tu sesión de Google.
  if (source.platform === 'cloud' && source.ref?.auth && source.ref.cloud === 'gdrive') {
    const file = newId() + (path.extname(source.ref.name || '').toLowerCase() || '.mp4');
    await google.downloadFile(source.ref.id, path.join(UPLOAD_DIR, file));
    return { file, mediaType: IMAGE_EXT.has(path.extname(file)) ? 'image' : 'video' };
  }
  if (source.platform === 'cloud' && source.ref?.auth && source.ref.cloud === 'mega') {
    const file = newId() + (path.extname(source.ref.name || '').toLowerCase() || '.mp4');
    await mega.downloadFile(source.ref.id, path.join(UPLOAD_DIR, file));
    return { file, mediaType: IMAGE_EXT.has(path.extname(file)) ? 'image' : 'video' };
  }
  if (source.platform === 'cloud') return cloud.download(source.ref, UPLOAD_DIR, newId());
  if (source.platform === 'instagram' && source.direct) {
    try {
      return { ...(await ig.downloadDirect(source.direct, source.directKind, UPLOAD_DIR, newId())), title: null };
    } catch (e) {
      // Caducado (a los días): con tu cuenta conectada, o el descargador, si el post es público.
      if (!ig.hasSession() && !(await ytdlpAvailable())) throw e;
      if (!ig.hasSession()) {
        try {
          return { ...(await downloadWithYtDlp(source.url)), mediaType: 'video', title: null };
        } catch {
          throw fail(502, 'El enlace de este video de Instagram ha caducado. Abre la colección en instagram.com, pulsa otra vez el marcador «Diva Routine» y pega lo copiado en Importar: se bajará lo que falta.');
        }
      }
    }
  }
  if (source.platform === 'instagram' && ig.hasSession()) {
    try {
      return { ...(await ig.download(source, UPLOAD_DIR, newId())), title: null };
    } catch (e) {
      if (e.session || !(await ytdlpAvailable())) throw e;
      const got = await ig.withCookieFile((args) => downloadWithYtDlp(source.url, args));
      return { ...got, mediaType: 'video', title: null };
    }
  }
  // YouTube, TikTok, Facebook, X: con tu sesión si la conectaste (videos privados o que piden cuenta).
  const net = social.netOf(source.url);
  if (net) return { ...(await social.withCookies(net, (args) => downloadWithYtDlp(source.url, args))), mediaType: 'video' };
  return { ...(await downloadWithYtDlp(source.url)), mediaType: 'video' };
}

/**
 * Trae a una biblioteca los posts nuevos de una colección de Instagram (los que ya se
 * importaron antes no se repiten, aunque los hayas borrado). La biblioteca queda enlazada
 * a la colección para poder sincronizarla. Devuelve los videos nuevos, sin guardarlos aún.
 */
async function importIgCollection(lib0, col, given = null, retry = []) {
  const entries = given || (await ig.collectionEntries(col.id));
  // Mientras se leía Instagram pudieron llegar cambios de otro ordenador: la biblioteca al día.
  const lib = db.libraries.find((l) => l.id === lib0.id) || lib0;
  lib.igCollections ||= [];
  let link = lib.igCollections.find((c) => c.id === col.id);
  if (!link) lib.igCollections.push((link = { id: col.id, name: col.name, seen: [] }));
  const seen = new Set(link.seen);
  // Lo que ya está en la carpeta (de antes, o de cuando se perdió el enlace) cuenta como visto.
  const have = new Set(db.videos.filter((v) => v.libraryId === lib.id && v.source?.igPk).map((v) => `${v.source.igPk}:${v.source.igIndex ?? ''}`));
  const created = [];
  for (const e of entries) {
    // Del marcador: los que se quedaron sin bajar (p. ej. caducó el enlace) se reintentan con el nuevo.
    if (e.direct) {
      for (const v of db.videos) {
        if (v.libraryId !== lib.id || v.source?.file || v.source?.igPk !== e.igPk || (v.source.igIndex ?? null) !== (e.igIndex ?? null)) continue;
        const before = structuredClone(v);
        Object.assign(v.source, { direct: e.direct, directKind: e.directKind });
        delete v.source.fetchError;
        libraryHistory.acceptAutomatic('videos', before, v, ['source']);
        retry.push(v);
      }
    }
    if (have.has(`${e.igPk}:${e.igIndex ?? ''}`)) seen.add(e.key);
    if (seen.has(e.key)) continue;
    seen.add(e.key);
    created.push(newVideo(lib.id, {
      title: e.title,
      source: { kind: 'link', url: e.url, platform: 'instagram', file: null, mediaType: null, igPk: e.igPk, igIndex: e.igIndex, thumb: e.thumb,
        ...(e.direct ? { direct: e.direct, directKind: e.directKind } : {}) },
    }));
  }
  link.seen = [...seen];
  link.syncedAt = now();
  return created;
}

/** Lista de reproducción de YouTube -> [{ url, title }] sin descargar nada. */
/**
 * Una lista de YouTube (lista de reproducción, «Ver más tarde», «Me gusta», canal) o de TikTok
 * (colección, perfil) -> { title, entries: [{ id, url, title }] }, con tu sesión si está conectada.
 */
async function readList(url) {
  const net = social.netOf(url);
  const tool = await ytdlp();
  const r = await social.withCookies(net, (args) => run(tool[0], [...tool[1], '--flat-playlist', '-J', ...args, ...extraArgs(), url]));
  let data;
  try {
    data = JSON.parse(r.out);
  } catch {
    const line = r.err.split('\n').filter((l) => /ERROR/.test(l)).slice(-1).join('');
    throw fail(502, `No se pudo leer la lista${net && !social.connected(net) ? ` (si es privada, conecta tu cuenta de ${social.NETS[net].name})` : ''}.${line ? ' ' + line.slice(0, 200) : ''}`);
  }
  const entries = (data.entries || []).filter((e) => e && (e.url || e.id)).map((e) => {
    const link = net === 'youtube' && e.id && !/^https?:/.test(e.url || '') ? `https://www.youtube.com/watch?v=${e.id}` : e.url || e.webpage_url;
    return { id: String(e.id || link), url: link, title: e.title || null };
  });
  return { title: data.title || data.uploader || 'Lista', entries };
}

/** Trae a la carpeta lo nuevo de una lista enlazada (lo ya importado no se repite, aunque se borrara). */
async function importList(lib0, list) {
  const { entries } = await readList(list.url);
  const lib = db.libraries.find((l) => l.id === lib0.id) || lib0;
  const link = (lib.lists ||= []).find((x) => x.url === list.url) || (lib.lists.push(list), list);
  const seen = new Set(link.seen || []);
  const created = [];
  for (const e of entries) {
    if (seen.has(e.id) || !e.url) continue;
    seen.add(e.id);
    created.push(newVideo(lib.id, { title: e.title || titleFromUrl(e.url), source: { kind: 'link', url: e.url, platform: detectPlatform(e.url), file: null, mediaType: null } }));
  }
  link.seen = [...seen];
  link.syncedAt = now();
  return created;
}

async function expandPlaylist(url) {
  const tool = await ytdlp();
  const r = await run(tool[0], [...tool[1], '--flat-playlist', '-J', ...extraArgs(), url]);
  let data;
  try {
    data = JSON.parse(r.out);
  } catch {
    throw fail(502, 'No se pudo leer la lista de reproducción.');
  }
  return (data.entries || [])
    .filter((e) => e && e.id)
    .map((e) => ({ url: `https://www.youtube.com/watch?v=${e.id}`, title: e.title || `YouTube ${e.id}` }));
}

// ---------- API ----------

const find = (list, id, what) => {
  const x = db[list].find((e) => e.id === id);
  if (!x) throw fail(404, `${what} no encontrado`);
  return x;
};
const pick = (obj, keys) => Object.fromEntries(keys.filter((k) => k in obj).map((k) => [k, obj[k]]));

// poster: imagen de portada (un fotograma), para la Biblioteca.
const VIDEO_EDITABLE = ['title', 'titleLocked', 'libraryId', 'notes', 'poster', 'pinnedTop'];
// titleLocked/categoryLocked: editados a mano, el análisis ya no los sustituye.
const EXERCISE_EDITABLE = ['folderId', 'tabs', 'pinnedTop', 'srcLabel', 'title', 'titleLocked', 'start', 'end', 'mode', 'keyframes', 'technique', 'category', 'categoryLocked', 'notes', 'aiPrompt'];
// pinned / pinnedIn: la rutina se ve arriba en esas bibliotecas (pinned, de antes: en la principal).
// topIn: en qué carpetas o bibliotecas está fijada arriba (el pin de su recuadro en la Biblioteca).
const ROUTINE_EDITABLE = ['name', 'subtitle', 'items', 'notes', 'pinned', 'pinnedIn', 'tabs', 'pinnedTop', 'tableStyle', 'topIn'];

const rootLibrary = () => db.libraries.find((l) => l.root) || db.libraries[0];

/** Ids de todas las subcarpetas (a cualquier profundidad) de una carpeta. */
function descendantsOf(id) {
  const out = [];
  const walk = (pid) => {
    for (const l of db.libraries) {
      if (l.parentId === pid && !out.includes(l.id)) {
        out.push(l.id);
        walk(l.id);
      }
    }
  };
  walk(id);
  return out;
}

/**
 * Carpeta madre válida para una carpeta (null = en la Biblioteca): tiene que existir, no ser
 * la raíz, y no ser la propia carpeta ni una de sus subcarpetas (no se puede meter en sí misma).
 */
function validParent(parentId, selfId) {
  if (!parentId) return null;
  const parent = find('libraries', parentId, 'Carpeta');
  if (parent.root) return null;
  if (selfId && (parentId === selfId || descendantsOf(selfId).includes(parentId))) {
    throw fail(400, 'Una carpeta no se puede meter dentro de sí misma');
  }
  return parent.id;
}

/** Biblioteca pedida por el navegador, o la raíz si no existe. */
const libraryOrRoot = (id) => (db.libraries.some((l) => l.id === id) ? id : rootLibrary().id);

function newVideo(libraryId, fields) {
  return { id: newId(), libraryId, title: 'Video', titleLocked: false, notes: '', createdAt: now(), ...fields };
}

function newExercise(videoId, fields) {
  return {
    id: newId(),
    videoId,
    title: 'Ejercicio',
    start: 0,
    end: null,
    mode: 'manual',
    keyframes: [],
    technique: { summary: '', tags: [], cues: [] },
    category: '',
    notes: '',
    createdAt: now(),
    ...pick(fields, EXERCISE_EDITABLE),
  };
}

/** Copia de un dibujo para guardarla dentro de una rutina (sin lo que solo sirve en la biblioteca). */
const snapOf = (e) => ({ title: e.title, category: e.category || '', start: e.start, end: e.end, keyframes: e.keyframes || [], technique: e.technique || { summary: '', tags: [], cues: [] }, notes: e.notes || '' });

// Viñetas (dibujos de cada fase) guardadas en uploads.
const framesOf = (ex) => (ex.keyframes || []).flatMap((k) => [k.img, k.origImg]).filter(Boolean);

function dropExercises(pred) {
  const dropped = db.exercises.filter(pred);
  const gone = new Set(dropped.map((e) => e.id));
  db.exercises = db.exercises.filter((e) => !gone.has(e.id));
  // Las rutinas no pierden lo que tenían: cada una se queda con su copia del dibujo.
  for (const r of db.routines) {
    for (const it of r.items) {
      const e = gone.has(it.exerciseId) && dropped.find((x) => x.id === it.exerciseId);
      if (e) it.snap = snapOf(e);
    }
  }
  const kept = referencedFiles(db);
  for (const f of dropped.flatMap(framesOf)) if (!kept.has(f)) holdUpload(f);
}

// ---------- ajustes: carpeta de datos ----------

/** Carpetas donde tendría sentido compartir los datos: discos de red, OneDrive, Google Drive, Dropbox. */
async function suggestDirs() {
  const out = [];
  if (process.platform === 'win32') {
    const r = await run('net', ['use']);
    // Con la ruta de red (\\equipo\carpeta) y no la letra: en otro ordenador la letra puede ser otra.
    for (const m of r.out.matchAll(/^\S*\s+([A-Z]:)\s+(\\\\\S+)/gm)) out.push({ label: `Disco de red ${m[1]} (${m[2]})`, dir: `${m[2]}\\Diva Routine` });
  }
  for (const k of ['OneDrive', 'OneDriveConsumer', 'OneDriveCommercial']) {
    if (process.env[k] && fs.existsSync(process.env[k]) && !out.some((o) => o.label === 'OneDrive')) {
      out.push({ label: 'OneDrive', dir: `%${k}%\\Diva Routine` });
    }
  }
  // Google Drive: como unidad G: (modo «transmitir») o como carpeta del usuario (modo «duplicar»).
  for (const g of ['G:\\Mi unidad', 'G:\\My Drive']) if (fs.existsSync(g)) out.push({ label: 'Google Drive', dir: `${g}\\Diva Routine` });
  for (const name of ['Mi unidad', 'My Drive', 'Google Drive']) {
    if (fs.existsSync(path.join(os.homedir(), name)) && !out.some((o) => o.label === 'Google Drive')) {
      out.push({ label: 'Google Drive', dir: `%USERPROFILE%\\${name}\\Diva Routine` });
    }
  }
  const dropbox = path.join(os.homedir(), 'Dropbox');
  if (fs.existsSync(dropbox)) out.push({ label: 'Dropbox', dir: '%USERPROFILE%\\Dropbox\\Diva Routine' });
  return out;
}

/** Tamaño de una carpeta en MB (para avisar de cuánto hay que copiar). */
async function folderMB(dir) {
  let total = 0;
  const walk = async (d) => {
    for (const ent of await fsp.readdir(d, { withFileTypes: true }).catch(() => [])) {
      const p = path.join(d, ent.name);
      if (ent.isDirectory()) await walk(p);
      else total += (await fsp.stat(p).catch(() => ({ size: 0 }))).size;
    }
  };
  await walk(dir);
  return Math.round(total / 1048576);
}

async function settingsInfo() {
  return {
    sizeMB: dataError ? null : await folderMB(DATA_DIR),
    host: HOST,
    dataDir: DATA_DIR,
    configured: config.dataDir || '',
    shared: SHARED,
    local: LOCAL_DIR,
    error: dataError,
    others: await othersOpen(),
    suggestions: await suggestDirs(),
  };
}

/**
 * Cambia la carpeta de datos. Si la nueva ya tiene datos (de otro ordenador), se usan esos;
 * si está vacía, se copian allí los de ahora. dir vacío = volver a la carpeta de este ordenador.
 * Después el servidor se reinicia (el lanzador lo vuelve a arrancar).
 */
async function changeDataDir(dirRaw) {
  const raw = String(dirRaw || '').trim();
  const target = raw ? path.resolve(expandEnv(raw)) : LOCAL_DIR;
  if (target === DATA_DIR) throw fail(400, 'Esa ya es la carpeta de datos que se está usando.');
  try {
    await fsp.mkdir(target, { recursive: true });
    const probe = path.join(target, `.prueba-${HOST}`);
    await fsp.writeFile(probe, 'ok');
    await fsp.unlink(probe);
  } catch (e) {
    throw fail(400, `No puedo escribir en «${target}» (${e.code || e.message}). ¿Existe y tienes permiso?`);
  }
  const adopted = fs.existsSync(path.join(target, 'db.json'));
  if (!adopted && !dataError) {
    // Copia de los datos (sin lo que es solo de este ordenador: la sesión de Instagram).
    await saveChain.catch(() => {});
    await fsp.cp(DATA_DIR, target, {
      recursive: true,
      filter: (src) => !/[\\/](presencia|instagram\.json|instagram-cookies\.txt)$|\.tmp$/.test(src),
    });
  }
  const next = { ...config };
  if (raw && target !== LOCAL_DIR) next.dataDir = raw;
  else delete next.dataDir;
  fs.writeFileSync(CONFIG_FILE, JSON.stringify(next, null, 2));
  console.log(`[ajustes] carpeta de datos: ${target} (${adopted ? 'usando los datos que ya había' : 'datos copiados'}). Reiniciando…`);
  setTimeout(() => leave(RESTART_CODE), 500);
  return { ok: true, dir: target, adopted, restart: true };
}

const fetching = new Map(); // id de video -> descarga en curso

async function fetchVideo(v0) {
  let got;
  // La descarga tarda: al acabar se usa el video tal como esté entonces (otro ordenador pudo
  // cambiar los datos, o incluso borrarlo).
  const current = () => db.videos.find((x) => x.id === v0.id);
  try {
    got = await downloadSource(v0.source);
  } catch (e) {
    // Se apunta para no reintentarlo solo cada vez que se abre la app (sí a mano).
    const v = current();
    if (v) {
      v.source.fetchError = String(e.message || e).slice(0, 300);
      await saveDb();
    }
    throw e;
  }
  const v = current();
  if (!v) return removeUpload(got.file);
  if (v.source.file) return removeUpload(got.file); // ya lo bajó otro ordenador
  await removeUpload(v.source.file, v);
  await removeUpload(v.poster, v); // la portada era del archivo anterior
  const before = structuredClone(v);
  delete v.source.fetchError;
  delete v.source.direct;
  delete v.source.directKind;
  delete v.poster;
  Object.assign(v.source, { file: got.file, mediaType: got.mediaType });
  if (got.title && !v.titleLocked) v.title = got.title.slice(0, 120);
  libraryHistory.acceptAutomatic('videos', before, v, ['source', 'poster', 'title']);
  await saveDb();
  joinSoon(); // ¿el mismo video ya estaba bajado en otra carpeta? Entonces, un solo archivo.
}

async function deleteVideo(v) {
  db.videos = db.videos.filter((x) => x !== v);
  dropExercises((e) => e.videoId === v.id);
  libraryHistory.capture(db); // Record the deletion before waiting on file operations.
  await removeUpload(v.source.file);
  await removeUpload(v.poster);
  await Promise.all([...heldUploads]);
  // La copia compartida en tu Drive, si la subiste tú.
  // Solo si ningún otro video (p. ej. una copia en otra carpeta) usa ese mismo archivo.
  if (!libraryHistory.active() && v.source.drive && v.source.driveBy && v.source.driveBy === google.email()?.toLowerCase()
    && !db.videos.some((x) => x.source?.drive === v.source.drive)) google.deleteFile(v.source.drive).catch(() => {});
}

async function handleApi(req, res, parts) {
  const [resource, id, action, sub] = parts;
  const method = req.method;

  // --- Spotify: ¿se puede escuchar este link incrustado? ---
  if (resource === 'spotify' && id === 'check' && method === 'GET') {
    const url = new URL(req.url, 'http://x').searchParams.get('url') || '';
    if (!/^https:\/\/open\.spotify\.com\//i.test(url)) throw fail(400, 'Link de Spotify no válido');
    return send(res, 200, await spotifyInfo(url));
  }

  // --- ajustes: carpeta de datos (compartida entre ordenadores o la de este) ---
  if (resource === 'backup') {
    if (id === 'info' && method === 'GET') {
      const files = await backup.listUploads(UPLOAD_DIR);
      return send(res, 200, { files: files.length, bytes: files.reduce((a, f) => a + f.size, 0), videos: db.videos.length, routines: db.routines.length });
    }
    if (!id && method === 'GET') {
      await saveChain.catch(() => {});
      res.writeHead(200, {
        'Content-Type': 'application/x-tar',
        'Content-Disposition': `attachment; filename="diva-routine-backup-${now().slice(0, 10)}.tar"`,
      });
      await backup.writeArchive(res, { dbJson: JSON.stringify(db), uploadDir: UPLOAD_DIR, version: DESKTOP?.version || '' }).catch((e) => {
        console.error('[backup]', e.message);
        res.destroy();
      });
      return;
    }
    if (!id && method === 'POST') return send(res, 200, await restoreBackup(req));
  }

  if (resource === 'settings') {
    if (!id && method === 'GET') return send(res, 200, await settingsInfo());
    if (id === 'data-dir' && method === 'POST') {
      const { dir } = await readJson(req);
      return send(res, 200, await changeDataDir(dir));
    }
  }
  // --- cuenta de Google (sincronizar con Google Drive) ---
  if (resource === 'google') {
    if (!id && method === 'GET') return send(res, 200, googleInfo());
    if (id === 'client' && method === 'POST') {
      // El JSON que descarga Google Cloud (o { client_id, client_secret }).
      const body = await readJson(req);
      await google.setClient(body.json ?? body);
      return send(res, 200, googleInfo());
    }
    if (id === 'login' && method === 'GET') {
      // Google vuelve a este ordenador (127.0.0.1) con el permiso; ver más abajo, en el servidor.
      // ?drive=1: también el permiso para ver tus carpetas de Drive (Redes → Google Drive).
      const wantDrive = new URL(req.url, 'http://x').searchParams.get('drive') === '1';
      // En la versión web, Google vuelve a la propia página de la app.
      const back = globalThis.jrWeb ? globalThis.jrWeb.origin + globalThis.jrWeb.base : `http://127.0.0.1:${PORT}/`;
      res.writeHead(302, { Location: google.loginUrl(back, { drive: wantDrive }) });
      return res.end();
    }
    if (id === 'storage' && method === 'GET') return send(res, 200, await google.storage());
    if (id === 'logout' && method === 'POST') {
      await google.logout();
      gs.reset();
      return send(res, 200, googleInfo());
    }
    if (id === 'sync' && method === 'POST') {
      if (!google.connected()) throw fail(400, 'Primero inicia sesión con Google.');
      await syncGoogle();
      return send(res, 200, googleInfo());
    }
    if (id === 'firebase' && method === 'POST') {
      // El bloque firebaseConfig de la consola de Firebase (para compartir con otras personas).
      const body = await readJson(req);
      await google.setFirebase(body.config ?? body);
      collab.sync().catch(() => {});
      return send(res, 200, googleInfo());
    }
  }
  if (resource === 'version' && method === 'GET') {
    // data: cambia cuando llegan cambios de otro ordenador; others: dónde más está abierta;
    // update: si hay una versión nueva de la app de escritorio.
    return send(res, 200, { version: await appVersion(), data: dataVersion, others: await othersOpen(), error: dataError, google: googleInfo(), collab: collab.status(), update: updateInfo() });
  }
  // --- actualizaciones de la app de escritorio ---
  if (resource === 'update') {
    if (!id && method === 'GET') return send(res, 200, updateInfo());
    if (!DESKTOP) throw fail(400, 'Las actualizaciones solas son de la app instalada.');
    if (id === 'check' && method === 'POST') {
      await DESKTOP.check();
      return send(res, 200, updateInfo());
    }
    if (id === 'install' && method === 'POST') {
      if (DESKTOP.update.state !== 'ready') throw fail(400, 'La nueva versión aún no está descargada.');
      send(res, 200, { ok: true });
      // Se cierra, se instala y se vuelve a abrir sola (tras guardar lo pendiente).
      await saveChain.catch(() => {});
      setTimeout(() => DESKTOP.install(), 300);
      return;
    }
  }
  if (dataError) throw fail(503, dataError);
  await syncFromDisk();

  if (resource === 'library-undo') {
    const owner = String(req.headers['x-library-undo'] || '');
    if (!/^[a-zA-Z0-9-]{1,80}$/.test(owner)) throw fail(400, 'Historial no válido.');
    if (method === 'GET') return send(res, 200, libraryHistory.status(owner));
    if (method === 'POST') {
      const { next, entry } = libraryHistory.prepare(owner, db);
      collab.guard(d => { d.libraries = next.libraries; d.videos = next.videos; });
      // Files are copied synchronously so synchronization cannot change the checked records
      // between conflict validation and applying their inverse.
      const files = new Set();
      for (const change of entry.changes.values()) {
        const r = change.before;
        if (!r) continue;
        if (change.kind === 'videos') { files.add(r.source?.file); files.add(r.poster); }
        if (change.kind === 'exercises') framesOf(r).forEach(f => files.add(f));
      }
      for (const file of files) {
        const from = file && safeJoin(TEMP_DIR, file), to = file && safeJoin(UPLOAD_DIR, file);
        if (from && to && !fs.existsSync(to) && fs.existsSync(from)) fs.copyFileSync(from, to);
      }
      for (const kind of COLLECTIONS) db[kind] = next[kind];
      await saveDb();
      libraryHistory.commit(owner, entry);
      return send(res, 200, libraryHistory.status(owner));
    }
  }

  if (resource === 'state' && method === 'GET') {
    return send(res, 200, {
      ...db,
      videos: db.videos.map(forClient),
      collab: collab.info(),
      update: updateInfo(),
      ytdlp: await ytdlpAvailable(),
      instagram: ig.status(),
      social: social.status(),
      ai: ai.status(),
      version: await appVersion(),
      data: dataVersion,
      sync: { shared: SHARED, dataDir: DATA_DIR, host: HOST, others: await othersOpen() },
      google: googleInfo(),
      mega: megaInfo(),
    });
  }

  // --- compartir con otras personas: carpetas, rutinas y dibujos ---
  if (resource === 'collab') {
    if (!id && method === 'GET') return send(res, 200, { ...collab.info(), rules: RULES });
    if (id === 'sync' && method === 'POST') {
      await collab.sync();
      return send(res, 200, collab.info());
    }
    if (id === 'share' && method === 'POST') {
      // { type: folder|routine|drawing, id, email? }: lo comparte (si no lo estaba) e invita a esa persona.
      const body = await readJson(req);
      let space = await collab.share(String(body.type || ''), String(body.id || ''));
      if (body.email) space = await collab.addMember(space.id, body.email);
      collab.sync().catch(() => {}); // sube ya lo que se comparte
      return send(res, 200, space);
    }
    if (id && action === 'members' && method === 'POST') {
      const { email } = await readJson(req);
      return send(res, 200, await collab.addMember(id, email));
    }
    if (id && action === 'members' && sub && method === 'DELETE') return send(res, 200, await collab.removeMember(id, sub));
    if (id && action === 'leave' && method === 'POST') {
      // Si es tuyo: dejar de compartirlo (te lo quedas). Si te lo compartieron: salir (se quita de aquí).
      const r = await collab.leave(id);
      return send(res, 200, r);
    }
  }

  // --- cuenta de Instagram (la sesión nunca sale del servidor) ---
  // --- otras redes: YouTube, TikTok, Facebook (la sesión nunca sale del servidor) ---
  if (resource === 'order' && !id && method === 'POST') {
    // { items: [{ kind: 'library'|'video', id }] }: el orden propio de lo que hay en un sitio
    // (carpetas, videos y fotos mezclados), del primero al último.
    // Las rutinas ancladas guardan su sitio en cada biblioteca (shelf): orderIn[shelf].
    const { items, shelf } = await readJson(req);
    const libraries = [];
    const videos = [];
    const routines = [];
    (Array.isArray(items) ? items : []).forEach((it, i) => {
      if (it.kind === 'library') libraries.push(Object.assign(find('libraries', it.id, 'Carpeta'), { order: i }));
      else if (it.kind === 'routine') {
        const r = find('routines', it.id, 'Rutina');
        r.orderIn = { ...(r.orderIn || {}), [String(shelf || '')]: i };
        routines.push(r);
      } else videos.push(Object.assign(find('videos', it.id, 'Video'), { order: i }));
    });
    await saveDb();
    return send(res, 200, { libraries, videos: videos.map(forClient), routines });
  }
  if (resource === 'copy' && !id && method === 'POST') {
    // { videos, folders, target }: copias en la carpeta o biblioteca target. Una carpeta se copia
    // entera, con sus subcarpetas. Los dibujos se quedan en el original.
    // Cada copia es un elemento aparte (su carpeta, su nombre, sus tramos y tiempos en las clases…),
    // pero el archivo del video y su portada se comparten: está una sola vez aquí y en tu Drive. Al
    // borrar o cambiar una copia, el archivo se queda mientras otra lo use (ver removeUpload).
    const body = await readJson(req);
    const dest = find('libraries', body.target, 'Carpeta');
    const parentOf = (l) => (l.root ? null : l.id);
    const libraries = [];
    const videos = [];
    const copyVideo = async (v, libraryId) => {
      const c = JSON.parse(JSON.stringify(v));
      Object.assign(c, { id: newId(), libraryId, createdAt: now() });
      delete c.addedBy;
      delete c.updatedAt;
      videos.push(c);
      return c.id;
    };
    const routines = new Set(); // rutinas añadidas a las clases copiadas (se añaden también a la copia)
    const copyFolder = async (l, parentId) => {
      const c = { id: newId(), name: l.name, parentId, createdAt: now() };
      libraries.push(c);
      const ids = new Map(); // id del video original → id de su copia
      for (const v of db.videos.filter((x) => x.libraryId === l.id)) ids.set(v.id, await copyVideo(v, c.id));
      for (const sub of db.libraries.filter((x) => x.parentId === l.id)) await copyFolder(sub, c.id);
      if (l.kind !== 'class') return;
      // Una clase se copia como clase: sus rutinas (en el mismo sitio), los tramos y tiempos de
      // cada cosa, lo excluido y la carátula, apuntando a las copias de sus videos.
      c.kind = 'class';
      const inClass = db.routines.filter((r) => (r.pinnedIn || []).includes(l.id));
      for (const r of inClass) {
        r.pinnedIn = [...new Set([...r.pinnedIn, c.id])];
        if (r.orderIn?.[l.id] != null) r.orderIn[c.id] = r.orderIn[l.id];
        if (r.topIn?.includes(l.id)) r.topIn = [...new Set([...r.topIn, c.id])];
        r.updatedAt = now();
        routines.add(r);
      }
      const items = {};
      for (const [key, set] of Object.entries(l.classItems || {})) {
        const to = ids.get(key) || (inClass.some((r) => r.id === key) ? key : null);
        if (to) items[to] = JSON.parse(JSON.stringify(set));
      }
      if (Object.keys(items).length) c.classItems = items;
      if (l.cover && ids.has(l.cover)) c.cover = ids.get(l.cover);
    };
    for (const vid of body.videos || []) await copyVideo(find('videos', vid, 'Video'), dest.id);
    for (const fid of body.folders || []) {
      const l = find('libraries', fid, 'Carpeta');
      if (fid === dest.id || descendantsOf(fid).includes(dest.id)) throw fail(400, 'Una carpeta no se puede copiar dentro de sí misma');
      await copyFolder(l, parentOf(dest));
    }
    db.libraries.push(...libraries);
    db.videos.push(...videos);
    await saveDb();
    return send(res, 200, { libraries, videos: videos.map(forClient), routines: [...routines] });
  }
  if (resource === 'cloud' && id === 'mega') {
    // Tu cuenta de MEGA: entrar (la contraseña no se guarda), ver tus carpetas, importar, y
    // si quieres, guardar también tus datos en la carpeta «Diva Routine» de tu MEGA.
    if (!action && method === 'GET') return send(res, 200, megaInfo());
    if (action === 'login' && method === 'POST') {
      const body = await readJson(req);
      await mega.login(body);
      return send(res, 200, megaInfo());
    }
    if (action === 'logout' && method === 'POST') {
      await mega.logout();
      ms.reset();
      return send(res, 200, megaInfo());
    }
    if (action === 'sync' && method === 'POST') {
      const body = await readJson(req);
      if (body.on !== undefined) await mega.setSync(body.on);
      if (mega.syncOn()) await ms.sync();
      else ms.reset();
      return send(res, 200, megaInfo());
    }
    if (action === 'storage' && method === 'GET') return send(res, 200, await mega.storageInfo());
    if (action === 'browse' && method === 'GET') {
      const fid = new URL(req.url, 'http://x').searchParams.get('id') || null;
      const r = await mega.browse(fid);
      for (const f of r.folders) f.libraries = db.libraries.filter((l) => l.cloudFolders?.some((c) => c.cloud === 'mega' && c.id === f.id)).map((l) => l.id);
      return send(res, 200, r);
    }
    if (action === 'import' && method === 'POST') {
      // { folders: [{ id, name }], files: [{ id, name }], libraryId }: cada carpeta, a una carpeta
      // de aquí (la suya si ya se importó: entonces solo lo nuevo); los archivos sueltos, a libraryId.
      const body = await readJson(req);
      const target = db.libraries.find((l) => l.id === body.libraryId) || rootLibrary();
      const mkVideo = (lib, f) => newVideo(lib.id, {
        title: String(f.name).replace(/\.[^.]+$/, '').slice(0, 120),
        source: { kind: 'link', url: 'https://mega.nz/', platform: 'cloud', cloud: 'mega', ref: { cloud: 'mega', auth: true, id: f.id, name: f.name }, file: null, mediaType: null },
      });
      const created = [];
      const libs = [];
      for (const fo of body.folders || []) {
        const media = await mega.folderMedia(String(fo.id));
        let lib = db.libraries.find((l) => l.cloudFolders?.some((c) => c.cloud === 'mega' && c.id === fo.id));
        if (!lib) {
          lib = { id: newId(), name: String(fo.name || 'MEGA').slice(0, 60), parentId: target.root ? null : target.id, createdAt: now() };
          db.libraries.push(lib);
        }
        lib.cloudFolders ||= [];
        let link = lib.cloudFolders.find((c) => c.cloud === 'mega' && c.id === fo.id);
        if (!link) lib.cloudFolders.push((link = { cloud: 'mega', id: String(fo.id), name: String(fo.name || ''), seen: [] }));
        const seen = new Set(link.seen);
        for (const f of media) {
          if (seen.has(f.id)) continue;
          seen.add(f.id);
          created.push(mkVideo(lib, f));
        }
        link.seen = [...seen];
        link.syncedAt = now();
        libs.push(lib);
      }
      for (const f0 of body.files || []) created.push(mkVideo(target, await mega.fileInfo(String(f0.id))));
      db.videos.push(...created);
      await saveDb();
      return send(res, 200, { libraries: libs, created: created.map(forClient) });
    }
  }
  if (resource === 'cloud' && id === 'gdrive' && action === 'folders' && method === 'GET') {
    // Tus carpetas de Google Drive (cuenta conectada en Redes), y si ya están importadas.
    if (!google.status().driveRead) throw fail(400, 'Conecta primero tu Google Drive.');
    const folders = await google.myDriveFolders();
    return send(res, 200, { folders: folders.map((f) => ({ id: f.id, name: f.name, libraries: db.libraries.filter((l) => l.cloudFolders?.some((c) => c.id === f.id)).map((l) => l.id) })) });
  }
  if (resource === 'cloud' && id === 'gdrive' && action === 'browse' && method === 'GET') {
    if (!google.status().driveRead) throw fail(400, 'Conecta primero tu Google Drive.');
    const fid = new URL(req.url, 'http://x').searchParams.get('id') || null;
    const r = await google.driveBrowse(fid);
    for (const f of r.folders) f.libraries = db.libraries.filter((l) => l.cloudFolders?.some((c) => (c.cloud || 'gdrive') === 'gdrive' && c.id === f.id)).map((l) => l.id);
    return send(res, 200, r);
  }
  if (resource === 'cloud' && id === 'gdrive' && action === 'pick' && method === 'POST') {
    // { folders: [{ id, name }], files: [{ id, name }], libraryId }: como en MEGA. Cada carpeta, a una
    // carpeta de aquí (la suya si ya se importó: entonces solo lo nuevo); los archivos sueltos, a libraryId.
    if (!google.status().driveRead) throw fail(400, 'Conecta primero tu Google Drive.');
    const body = await readJson(req);
    const target = db.libraries.find((l) => l.id === body.libraryId) || rootLibrary();
    const mkVideo = (lib, f) => newVideo(lib.id, {
      title: String(f.name).replace(/\.[^.]+$/, '').slice(0, 120),
      source: { kind: 'link', url: `https://drive.google.com/file/d/${f.id}/view`, platform: 'cloud', cloud: 'gdrive', ref: { cloud: 'gdrive', auth: true, id: f.id, name: f.name }, file: null, mediaType: null },
    });
    const created = [];
    const libs = [];
    for (const fo of body.folders || []) {
      const media = await google.driveFolderMedia(String(fo.id));
      let lib = db.libraries.find((l) => l.cloudFolders?.some((c) => (c.cloud || 'gdrive') === 'gdrive' && c.id === fo.id));
      if (!lib) {
        lib = { id: newId(), name: String(fo.name || 'Google Drive').slice(0, 60), parentId: target.root ? null : target.id, createdAt: now() };
        db.libraries.push(lib);
      }
      lib.cloudFolders ||= [];
      let link = lib.cloudFolders.find((c) => (c.cloud || 'gdrive') === 'gdrive' && c.id === fo.id);
      if (!link) lib.cloudFolders.push((link = { cloud: 'gdrive', id: String(fo.id), name: String(fo.name || ''), seen: [] }));
      const seen = new Set(link.seen);
      for (const f of media) {
        if (seen.has(f.id)) continue;
        seen.add(f.id);
        created.push(mkVideo(lib, f));
      }
      link.seen = [...seen];
      link.syncedAt = now();
      libs.push(lib);
    }
    for (const f0 of body.files || []) created.push(mkVideo(target, await google.driveFileInfo(String(f0.id))));
    db.videos.push(...created);
    await saveDb();
    return send(res, 200, { libraries: libs, created: created.map(forClient) });
  }
  if (resource === 'cloud' && id === 'gdrive' && action === 'import' && method === 'POST') {
    // { id, name, parentId? }: una carpeta de tu Drive a una carpeta de aquí (la suya si ya la
    // importaste: entonces solo trae lo nuevo).
    const body = await readJson(req);
    const media = await google.driveFolderMedia(String(body.id));
    let lib = db.libraries.find((l) => l.cloudFolders?.some((c) => c.id === body.id));
    const isNew = !lib;
    if (isNew) lib = { id: newId(), name: String(body.name || 'Google Drive').slice(0, 60), parentId: validParent(body.parentId, null), createdAt: now() };
    lib.cloudFolders ||= [];
    let link = lib.cloudFolders.find((c) => c.id === body.id);
    if (!link) lib.cloudFolders.push((link = { cloud: 'gdrive', id: String(body.id), name: String(body.name || ''), seen: [] }));
    const seen = new Set(link.seen);
    const created = [];
    for (const f of media) {
      if (seen.has(f.id)) continue;
      seen.add(f.id);
      created.push(newVideo(lib.id, {
        title: f.name.replace(/\.[^.]+$/, '').slice(0, 120),
        source: { kind: 'link', url: `https://drive.google.com/file/d/${f.id}/view`, platform: 'cloud', cloud: 'gdrive', ref: { cloud: 'gdrive', auth: true, id: f.id, name: f.name }, file: null, mediaType: null },
      }));
    }
    link.seen = [...seen];
    link.syncedAt = now();
    if (isNew) db.libraries.push(lib);
    db.videos.push(...created);
    await saveDb();
    return send(res, 200, { library: db.libraries.find((l) => l.id === lib.id) || lib, created });
  }
  if (resource === 'cloud' && id === 'import' && method === 'POST') {
    // { url, libraryId }: un archivo va a esa carpeta; una carpeta, a una carpeta nueva dentro.
    const body = await readJson(req);
    const url = String(body.url || '').trim();
    if (!/^https?:\/\//i.test(url) || !cloud.cloudOf(url)) throw fail(400, 'Pega el link compartido de Google Drive, Dropbox, OneDrive o MEGA.');
    const target = db.libraries.find((l) => l.id === body.libraryId) || rootLibrary();
    const found = await cloud.list(url);
    try {
      if (!found.items.length) throw fail(400, 'Ahí no hay videos ni fotos (o no se pueden ver con ese link).');
      let lib = target;
      if (found.folder) {
        lib = { id: newId(), name: String(found.name).slice(0, 60), parentId: target.root ? null : target.id, createdAt: now() };
        db.libraries.push(lib);
      }
      const created = [];
      for (const it of found.items) {
        const v = newVideo(lib.id, {
          title: it.name.replace(/\.[^.]+$/, '').slice(0, 120),
          source: { kind: 'link', url, platform: 'cloud', cloud: cloud.cloudOf(url), ref: it.ref, file: null, mediaType: null },
        });
        // De Dropbox, una carpeta ya viene bajada (en .zip): se guarda ya.
        if (it.ref.local) {
          Object.assign(v.source, await cloud.download(it.ref, UPLOAD_DIR, newId()));
          delete v.source.ref.local;
        }
        created.push(v);
      }
      db.videos.push(...created);
      await saveDb();
      return send(res, 200, { library: lib, created: created.map(forClient) });
    } finally {
      await found.cleanup?.();
    }
  }
  if (resource === 'social') {
    if (!id && method === 'GET') return send(res, 200, social.status());
    if (social.NETS[id] && !action && method === 'POST') {
      const { cookies } = await readJson(req);
      return send(res, 200, await social.connect(id, cookies));
    }
    if (social.NETS[id] && !action && method === 'DELETE') return send(res, 200, await social.disconnect(id));
    if (id === 'youtube' && action === 'lists' && method === 'GET') {
      // Tus listas de YouTube (con tu sesión), más «Ver más tarde» y «Me gusta».
      if (!social.connected('youtube')) throw fail(400, 'Conecta primero tu cuenta de YouTube.');
      const mine = await readList('https://www.youtube.com/feed/playlists').catch(() => ({ entries: [] }));
      const lists = [
        { name: 'Ver más tarde', url: 'https://www.youtube.com/playlist?list=WL' },
        { name: 'Videos que me gustan', url: 'https://www.youtube.com/playlist?list=LL' },
        ...mine.entries.filter((e) => /list=/.test(e.url)).map((e) => ({ name: e.title || 'Lista', url: e.url })),
      ].map((l) => ({ ...l, libraries: db.libraries.filter((x) => x.lists?.some((y) => y.url === l.url)).map((x) => x.id) }));
      return send(res, 200, { lists });
    }
    if (id === 'lists' && action === 'import' && method === 'POST') {
      // { url, name?, libraryId? }: sin libraryId, a una carpeta nueva con el nombre de la lista.
      const body = await readJson(req);
      const url = String(body.url || '').trim();
      if (!/^https?:\/\//i.test(url) || !social.netOf(url)) throw fail(400, 'Pega el link de una lista de YouTube o de una colección o perfil de TikTok.');
      const info = await readList(url);
      if (!info.entries.length) throw fail(400, 'Esa lista está vacía (o es privada y falta conectar la cuenta).');
      let lib = db.libraries.find((l) => l.id === body.libraryId) || db.libraries.find((l) => l.lists?.some((x) => x.url === url));
      const isNew = !lib;
      if (isNew) lib = { id: newId(), name: String(body.name || info.title).slice(0, 60), parentId: validParent(body.parentId, null), createdAt: now() };
      const created = await importList(lib, { url, name: String(body.name || info.title).slice(0, 80), net: social.netOf(url), seen: [] });
      if (isNew) db.libraries.push(lib);
      db.videos.push(...created);
      await saveDb();
      return send(res, 200, { library: db.libraries.find((l) => l.id === lib.id) || lib, created });
    }
    if (id === 'lists' && action === 'unlink' && method === 'POST') {
      // { libraryId, url }: deja de sincronizar esa lista (lo importado se queda).
      const { libraryId, url } = await readJson(req);
      const lib = find('libraries', libraryId, 'Carpeta');
      lib.lists = (lib.lists || []).filter((x) => x.url !== url);
      await saveDb();
      return send(res, 200, lib);
    }
  }

  if (resource === 'instagram') {
    if (!id && method === 'GET') return send(res, 200, ig.status());
    if (!id && method === 'POST') {
      const { cookies } = await readJson(req);
      return send(res, 200, await ig.connect(cookies));
    }
    if (id === 'login' && method === 'POST') return send(res, 200, await ig.login());
    if (!id && method === 'DELETE') return send(res, 200, await ig.disconnect());
    if (id === 'collections' && !action && method === 'GET') {
      let list;
      try {
        list = await ig.listCollections();
      } catch (e) {
        if (e.session) throw e;
        throw fail(502, `No pude leer la lista de tus colecciones: ${e.message}`);
      }
      const collections = list.map((c) => ({
        ...c,
        libraries: db.libraries.filter((l) => l.igCollections?.some((x) => x.id === c.id)).map((l) => l.id),
      }));
      return send(res, 200, { collections });
    }
    if (id === 'collections' && action === 'import' && method === 'POST') {
      // { id, name, libraryId? }: sin libraryId va a la biblioteca de esa colección (se crea si no existe).
      const body = await readJson(req);
      const col = { id: String(body.id || ''), name: String(body.name || 'Instagram').slice(0, 60) };
      if (!col.id) throw fail(400, 'Falta la colección');
      let lib = db.libraries.find((l) => l.id === body.libraryId)
        || db.libraries.find((l) => l.igCollections?.some((x) => x.id === col.id));
      const isNew = !lib;
      if (isNew) lib = { id: newId(), name: col.name, parentId: validParent(body.parentId, null), createdAt: now() };
      const created = await importIgCollection(lib, col);
      if (isNew) db.libraries.push(lib);
      db.videos.push(...created);
      await saveDb();
      return send(res, 200, { library: db.libraries.find((l) => l.id === lib.id) || lib, created });
    }
  }

  // --- bibliotecas ---
  if (resource === 'libraries') {
    if (!id && method === 'POST') {
      // parentId: carpeta dentro de otra (sin él, va en la Biblioteca).
      const { name, parentId, shelf, kind } = await readJson(req);
      // shelf: una biblioteca más (con sus propias carpetas), no una carpeta.
      // kind 'class': una carpeta que se reproduce seguida, en su orden, como una lista.
      const lib = shelf
        ? { id: newId(), name: String(name || 'Nueva biblioteca').slice(0, 60), shelf: true, createdAt: now() }
        : { id: newId(), name: String(name || (kind === 'class' ? 'Nueva clase' : 'Nueva carpeta')).slice(0, 60), parentId: validParent(parentId, null), createdAt: now(), ...(kind === 'class' ? { kind: 'class' } : {}) };
      db.libraries.push(lib);
      await saveDb();
      return send(res, 201, lib);
    }
    if (id === 'promote' && method === 'POST') {
      // La principal no se comparte (es la base de la app): se pasa todo lo suyo a una biblioteca
      // nueva con su nombre y su sitio, y la principal queda vacía (y oculta) por debajo.
      const main = rootLibrary();
      const shelf = { id: newId(), name: main.name && main.name !== 'General' ? main.name : 'Biblioteca', shelf: true, order: main.order ?? -1, createdAt: now() };
      if (main.igCollections?.length) shelf.igCollections = main.igCollections;
      if (main.lists?.length) shelf.lists = main.lists;
      db.libraries.push(shelf);
      for (const l of db.libraries) if (!l.root && !l.shelf && !l.parentId) l.parentId = shelf.id;
      for (const v of db.videos) if (v.libraryId === main.id) v.libraryId = shelf.id;
      for (const r of db.routines) if (r.pinnedIn?.includes(main.id) || (r.pinned && !r.pinnedIn)) r.pinnedIn = [...new Set([...(r.pinnedIn || []).filter((x) => x !== main.id), shelf.id])];
      main.name = 'General';
      main.order = 1e6;
      delete main.igCollections;
      delete main.lists;
      await saveDb();
      return send(res, 200, { shelf });
    }
    if (id === 'order' && method === 'POST') {
      // { ids }: el orden de unas carpetas (las de un mismo sitio), de la primera a la última.
      const { ids } = await readJson(req);
      const libs = (Array.isArray(ids) ? ids : []).map((x) => find('libraries', x, 'Carpeta'));
      libs.forEach((l, i) => (l.order = i));
      await saveDb();
      return send(res, 200, { libraries: libs });
    }
    const lib = find('libraries', id, 'Biblioteca');
    if (action === 'sync' && method === 'POST') {
      // Trae los posts nuevos de las colecciones de Instagram enlazadas a esta biblioteca.
      const created = [];
      const errors = [];
      // Nombres actuales de las colecciones (por si se cambiaron en Instagram).
      const current = new Map(lib.igCollections?.length ? (await ig.listCollections().catch(() => [])).map((c) => [c.id, c.name]) : []);
      // Listas de YouTube y TikTok enlazadas a la carpeta: lo nuevo desde la última vez.
      for (const list of lib.lists || []) {
        try {
          created.push(...(await importList(lib, list)));
        } catch (e) {
          errors.push(`${list.name}: ${e.message}`);
        }
      }
      for (const col of lib.igCollections || []) {
        if (current.get(col.id) && current.get(col.id) !== col.name) col.name = current.get(col.id);
        try {
          created.push(...(await importIgCollection(lib, col)));
        } catch (e) {
          if (!created.length && (e.session || lib.igCollections.length === 1)) throw e;
          errors.push(`${col.name}: ${e.message}`);
          if (e.session) break;
        }
      }
      db.videos.push(...created);
      // La carpeta toma el nombre de la colección si solo tiene esa colección, nada más importado
      // (ni subcarpetas) y no le pusiste tú otro nombre.
      const cur = db.libraries.find((l) => l.id === lib.id) || lib;
      const only = cur.igCollections?.length === 1 && !cur.nameLocked
        && !db.libraries.some((l) => l.parentId === cur.id)
        && db.videos.filter((v) => v.libraryId === cur.id).every((v) => v.source?.platform === 'instagram' && v.source.igPk);
      if (only && cur.igCollections[0].name && cur.name !== cur.igCollections[0].name) cur.name = cur.igCollections[0].name.slice(0, 60);
      await saveDb();
      return send(res, 200, { library: cur, created, errors });
    }
    if (method === 'PUT') {
      const body = await readJson(req);
      if ('parentId' in body && !lib.root) {
        const parentId = validParent(body.parentId, lib.id);
        collab.guard((d) => (d.libraries.find((l) => l.id === lib.id).parentId = parentId));
        lib.parentId = parentId;
      }
      if (body.name && String(body.name).slice(0, 60) !== lib.name) {
        lib.name = String(body.name).slice(0, 60);
        lib.nameLocked = true; // nombre tuyo: sincronizar con Instagram ya no lo cambia
      }
      if (body.nameLocked === false) delete lib.nameLocked; // vuelve a seguir el nombre de la colección
      if ('pinnedTop' in body) body.pinnedTop ? (lib.pinnedTop = true) : delete lib.pinnedTop; // fijada arriba
      // Carátula: una foto o un video de dentro de la carpeta (null la quita).
      if ('cover' in body) {
        if (body.cover && db.videos.some((v) => v.id === body.cover && v.libraryId === lib.id)) lib.cover = String(body.cover);
        else delete lib.cover;
      }
      // Clase: cuánto se ve cada cosa. Video: { start, end } en segundos; foto o rutina: { secs }.
      if (lib.kind === 'class' && body.classItems && typeof body.classItems === 'object') {
        const num = (x, max) => (Number.isFinite(+x) && +x >= 0 ? Math.min(+x, max) : null);
        const out = {};
        for (const [key, v] of Object.entries(body.classItems)) {
          if (!/^[\w-]{1,40}$/.test(key) || !v || typeof v !== 'object') continue;
          const item = {};
          const start = num(v.start, 86400);
          const end = num(v.end, 86400);
          const secs = num(v.secs, 3600);
          const dur = num(v.dur, 86400); // duración de una canción de Spotify, cuando ya se sabe
          if (start != null) item.start = start;
          if (dur) item.dur = dur;
          if (end != null && (start == null || end > start)) item.end = end;
          if (secs) item.secs = secs;
          if (v.skip === true) item.skip = true; // excluido de la clase
          if (Object.keys(item).length) out[key] = item;
        }
        lib.classItems = out;
      }
      await saveDb();
      return send(res, 200, lib);
    }
    if (action === 'collections' && sub && method === 'DELETE') {
      // Deja de sincronizar esa colección (los videos ya importados se quedan).
      lib.igCollections = (lib.igCollections || []).filter((c) => c.id !== sub);
      await saveDb();
      return send(res, 200, lib);
    }
    if (!action && method === 'DELETE') {
      if (lib.root) {
        // La raíz no desaparece (es donde se importa lo suelto): se vacía.
        for (const v of db.videos.filter((x) => x.libraryId === id)) await deleteVideo(v);
        lib.igCollections = [];
      } else {
        // La carpeta, sus subcarpetas y todo lo que tienen dentro.
        const gone = new Set([id, ...descendantsOf(id)]);
        collab.guard((d) => {
          d.libraries = d.libraries.filter((l) => !gone.has(l.id));
          d.videos = d.videos.filter((v) => !gone.has(v.libraryId));
        });
        for (const v of db.videos.filter((x) => gone.has(x.libraryId))) await deleteVideo(v);
        db.libraries = db.libraries.filter((l) => !gone.has(l.id));
      }
      await saveDb();
      return send(res, 200, { ok: true });
    }
  }

  // --- videos ---
  if (resource === 'videos') {
    if (id === 'order' && method === 'POST') {
      // { ids }: el orden de unos videos o fotos (los de una misma carpeta), del primero al último.
      const { ids } = await readJson(req);
      const vids = (Array.isArray(ids) ? ids : []).map((x) => find('videos', x, 'Video'));
      vids.forEach((v, i) => (v.order = i));
      await saveDb();
      return send(res, 200, { videos: vids.map(forClient) });
    }
    if (!id && method === 'POST') {
      // Alta por links: { urls, libraryId }. Las listas de YouTube se expanden en sus videos.
      const { urls = [], libraryId } = await readJson(req);
      const created = [];
      const errors = [];
      const retry = [];
      for (const raw of urls.map((u) => String(u || '').trim()).filter(Boolean)) {
        if (raw.startsWith(IG_BUNDLE)) {
          let bundle;
          try {
            bundle = readIgBundle(raw);
          } catch (e) {
            errors.push(`Colección de Instagram: ${e.message}`);
            continue;
          }
          const col = { id: bundle.id, name: bundle.name };
          let lib = db.libraries.find((l) => l.id === libraryId) || rootLibrary();
          let isNew = false;
          if (lib.root) {
            lib = db.libraries.find((l) => l.igCollections?.some((c) => c.id === col.id))
              || ((isNew = true), { id: newId(), name: col.name.slice(0, 60), createdAt: now() });
          }
          created.push(...(await importIgCollection(lib, col, bundle.entries, retry)));
          if (isNew) db.libraries.push(lib);
          continue;
        }
        if (!/^https?:\/\//i.test(raw)) {
          errors.push(`${raw}: no es un link`);
          continue;
        }
        // Un link de la propia app (p. ej. al arrastrar una pestaña) no es un video.
        if (/^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?\//i.test(raw)) {
          errors.push(`${raw}: es un link de la propia app`);
          continue;
        }
        if (isIgCollection(raw)) {
          if (!ig.hasSession()) {
            errors.push(ig.status().canLogin
              ? `${raw}: es una colección privada: inicia sesión en Instagram para importarla`
              : `${raw}: es una colección privada: solo la ves tú con tu sesión. Ábrela en instagram.com y pulsa el marcador «Diva Routine» (sin conectar tu cuenta), o conecta tu cuenta de Instagram (botón «Conectar Instagram» a la izquierda)`);
            continue;
          }
          // Pegada fuera de una carpeta, la colección va a su propia carpeta (la que ya tenga, o una nueva).
          const col = ig.parseCollectionUrl(raw);
          let lib = db.libraries.find((l) => l.id === libraryId) || rootLibrary();
          let isNew = false;
          if (lib.root) {
            lib = db.libraries.find((l) => l.igCollections?.some((c) => c.id === col.id))
              || ((isNew = true), { id: newId(), name: col.name.slice(0, 60), createdAt: now() });
          }
          try {
            created.push(...(await importIgCollection(lib, col)));
            if (isNew) db.libraries.push(lib);
          } catch (e) {
            errors.push(`${raw}: ${e.message}${e.session && !ig.status().canLogin ? ' También puedes importarla sin tu cuenta: ábrela en instagram.com y pulsa el marcador «Diva Routine» (en «Conectar Instagram»).' : ''}`);
          }
          continue;
        }
        const sp = detectPlatform(raw) === 'spotify' ? await spotifyInfo(raw) : null;
        let entries = [{ url: raw, title: sp?.title || null, duration: sp?.duration || null, thumb: sp?.thumb || null }];
        if (isPlaylist(raw)) {
          try {
            entries = await expandPlaylist(raw);
          } catch (e) {
            errors.push(`${raw}: ${e.message}`);
            continue;
          }
        }
        for (const e of entries) {
          created.push(
            newVideo(libraryOrRoot(libraryId), {
              title: e.title || titleFromUrl(e.url),
              source: { kind: 'link', url: e.url, platform: detectPlatform(e.url), file: null, mediaType: null, ...(e.duration ? { duration: e.duration } : {}), ...(e.thumb ? { thumb: e.thumb } : {}) },
            })
          );
        }
      }
      db.videos.push(...created);
      await saveDb();
      if (retry.length) bumpData();
      return send(res, 201, { created, errors, retry: retry.map(forClient) });
    }
    if (id === 'upload' && method === 'POST') {
      const up = await receiveUpload(req);
      const v = newVideo(libraryOrRoot(String(req.headers['x-library'] || '')), {
        title: up.original.replace(/\.[^.]+$/, ''),
        source: { kind: up.mediaType === 'image' ? 'photo' : up.mediaType === 'audio' ? 'audio' : 'upload', url: '', platform: 'local', file: up.file, mediaType: up.mediaType },
      });
      db.videos.push(v);
      await saveDb();
      return send(res, 201, v);
    }
    if (id === 'delete' && method === 'POST') {
      // Borrado de varios a la vez: { ids }.
      const { ids = [] } = await readJson(req);
      const gone = db.videos.filter((v) => ids.includes(v.id));
      collab.guard((d) => (d.videos = d.videos.filter((v) => !ids.includes(v.id))));
      for (const v of gone) await deleteVideo(v);
      await saveDb();
      return send(res, 200, { deleted: gone.length });
    }
    const v = find('videos', id, 'Video');
    if (action === 'exercises' && method === 'DELETE') {
      dropExercises((e) => e.videoId === v.id);
      await saveDb();
      return send(res, 200, { ok: true });
    }
    if (!action && method === 'PUT') {
      const body = pick(await readJson(req), VIDEO_EDITABLE);
      const automaticPoster = req.headers['x-automatic-poster'] === '1' && Object.keys(body).length === 1 && 'poster' in body;
      if ('libraryId' in body) {
        find('libraries', body.libraryId, 'Carpeta');
        collab.guard((d) => (d.videos.find((x) => x.id === v.id).libraryId = body.libraryId));
      }
      if ('poster' in body && v.poster && v.poster !== body.poster) await removeUpload(v.poster, v);
      const before = automaticPoster ? structuredClone(v) : null;
      Object.assign(v, body);
      if (automaticPoster) libraryHistory.acceptAutomatic('videos', before, v, ['poster']);
      await saveDb();
      return send(res, 200, forClient(v));
    }
    if (!action && method === 'DELETE') {
      collab.guard((d) => (d.videos = d.videos.filter((x) => x.id !== v.id)));
      await deleteVideo(v);
      await saveDb();
      return send(res, 200, { ok: true });
    }
    if (action === 'file' && method === 'POST') {
      // Adjunta el archivo a un video que solo tenía link.
      const up = await receiveUpload(req);
      await removeUpload(v.source.file, v);
      await removeUpload(v.poster, v);
      delete v.poster;
      delete v.source.fetchError;
      Object.assign(v.source, { file: up.file, mediaType: up.mediaType });
      await saveDb();
      return send(res, 200, v);
    }
    if (action === 'fetch' && method === 'POST') {
      if (remoteCopy(v) && v.source.file) {
        // Compartido por otra persona (o subido desde otro ordenador tuyo): de su Drive.
        if (!hasUpload(v.source.file)) {
          if (!fetching.has(v.id)) fetching.set(v.id, fetchShared(v).finally(() => fetching.delete(v.id)));
          await fetching.get(v.id);
        }
        return send(res, 200, forClient(db.videos.find((x) => x.id === v.id) || v));
      }
      if (!v.source.url) throw fail(400, 'Este video no tiene link');
      // Ya descargado (p. ej. desde otra pestaña): no se vuelve a bajar.
      if (v.source.file) return send(res, 200, v);
      // Si otra pestaña lo está descargando ahora mismo, se espera a esa misma descarga.
      if (!fetching.has(v.id)) fetching.set(v.id, fetchVideo(v).finally(() => fetching.delete(v.id)));
      await fetching.get(v.id);
      return send(res, 200, db.videos.find((x) => x.id === v.id) || v);
    }
    if (action === 'auto' && method === 'POST') {
      // Resultado de la extracción automática: sustituye los ejercicios automáticos
      // anteriores de este video (los manuales se quedan).
      const { exercises = [] } = await readJson(req);
      dropExercises((e) => e.videoId === v.id && e.mode === 'auto');
      const created = exercises.map((e) => newExercise(v.id, { ...e, mode: 'auto' }));
      db.exercises.push(...created);
      await saveDb();
      return send(res, 200, { exercises: db.exercises.filter((e) => e.videoId === v.id) });
    }
  }

  // --- IA en la nube: si hay Premium y qué motor y estilo se han elegido ---
  if (resource === 'ai') {
    if (!id && method === 'GET') {
      await ai.refresh();
      return send(res, 200, ai.status());
    }
    if (id === 'license' && method === 'POST') {
      await ai.activate((await readJson(req)).key);
      return send(res, 200, ai.status());
    }
    if (id === 'credits' && method === 'POST') {
      await ai.redeemPack((await readJson(req)).key);
      return send(res, 200, ai.status());
    }
    if (id === 'license' && method === 'DELETE') {
      await ai.deactivate();
      return send(res, 200, ai.status());
    }
    if (id === 'choice' && method === 'POST') {
      await ai.setChoice(await readJson(req));
      return send(res, 200, ai.status());
    }
  }

  // --- viñetas: imagen de una fase (webp/png), se guarda y se devuelve su nombre ---
  if (resource === 'restore-frames' && !id && method === 'POST') {
    const { files } = await readJson(req);
    for (const f of Array.isArray(files) ? files : []) {
      const from = safeJoin(TEMP_DIR, String(f));
      const to = safeJoin(UPLOAD_DIR, String(f));
      if (from && to) await moveFile(from, to).catch(() => {});
    }
    return send(res, 200, { ok: true });
  }
  if (resource === 'frames' && !id && method === 'POST') {
    const up = await receiveUpload(req);
    if (up.mediaType !== 'image') {
      await removeUpload(up.file);
      throw fail(415, 'La viñeta tiene que ser una imagen');
    }
    return send(res, 201, { file: up.file });
  }

  // --- ejercicios (tramos de un video) ---
  if (resource === 'exercises') {
    if (id === 'order' && method === 'POST') {
      // { ids }: el orden de los dibujos en el Creador de rutinas, del primero al último.
      const { ids } = await readJson(req);
      (Array.isArray(ids) ? ids : []).forEach((x, i) => (find('exercises', x, 'Ejercicio').drawOrder = i));
      await saveDb();
      return send(res, 200, { ok: true });
    }
    if (!id && method === 'POST') {
      const body = await readJson(req);
      find('videos', body.videoId, 'Video');
      const ex = newExercise(body.videoId, body);
      db.exercises.push(ex);
      await saveDb();
      return send(res, 201, ex);
    }
    const ex = find('exercises', id, 'Ejercicio');
    // Redibujar una fase con IA. La viñeta de antes queda en origImg para poder volver a ella;
    // las fases ya redibujadas van de referencia para que salga la misma persona.
    if (action === 'redraw' && method === 'POST') {
      const n = Number(sub);
      const { image } = await readJson(req);
      if (!ex.keyframes?.[n]?.img || typeof image !== 'string') throw fail(400, 'Esa fase no tiene dibujo.');
      const done = ex.keyframes.slice(0, n).filter((k) => k.origImg).slice(-4).map((k) => k.img);
      const references = (await Promise.all(done.map(async (f) => {
        const data = await fsp.readFile(path.join(UPLOAD_DIR, f)).catch(() => null);
        return data && { data, mime: f.endsWith('.png') ? 'image/png' : 'image/jpeg' };
      }))).filter(Boolean);
      const out = await ai.redraw(image, references, ex.aiPrompt);
      const file = `${newId()}.${out.ext}`;
      await fsp.writeFile(path.join(UPLOAD_DIR, file), out.data);
      // Mientras respondía Google pueden haber llegado cambios de otro ordenador.
      const cur = find('exercises', id, 'Ejercicio');
      const k = cur.keyframes?.[n];
      if (!k?.img) {
        await removeUpload(file);
        throw fail(409, 'El ejercicio cambió mientras se redibujaba. Prueba otra vez.');
      }
      const replaced = k.origImg ? k.img : null;
      k.origImg ||= k.img;
      k.img = file;
      await saveDb();
      if (replaced) await removeUpload(replaced);
      return send(res, 200, cur);
    }
    if (action === 'restore' && method === 'POST') {
      const made = (ex.keyframes || []).filter((k) => k.origImg);
      const gone = made.map((k) => k.img);
      for (const k of made) {
        k.img = k.origImg;
        delete k.origImg;
      }
      await saveDb();
      for (const f of gone) await removeUpload(f);
      return send(res, 200, ex);
    }
    if (method === 'PUT') {
      const before = framesOf(ex);
      Object.assign(ex, pick(await readJson(req), EXERCISE_EDITABLE));
      const now = new Set(framesOf(ex));
      for (const f of before) if (!now.has(f)) removeUpload(f); // viñetas sustituidas
      await saveDb();
      return send(res, 200, ex);
    }
    if (method === 'DELETE') {
      dropExercises((e) => e.id === ex.id);
      await saveDb();
      return send(res, 200, { ok: true });
    }
  }

  // --- carpetas de secuencias (Creador de rutinas) ---
  if (resource === 'seq-folders') {
    if (!id && method === 'POST') {
      const name = String((await readJson(req)).name || '').trim().slice(0, 60);
      if (!name) throw fail(400, 'Ponle un nombre a la carpeta.');
      const folder = { id: newId(), name, createdAt: now(), updatedAt: now() };
      (db.seqFolders ||= []).push(folder);
      await saveDb();
      return send(res, 201, folder);
    }
    const folder = find('seqFolders', id, 'Carpeta');
    if (method === 'PUT') {
      const name = String((await readJson(req)).name || '').trim().slice(0, 60);
      if (!name) throw fail(400, 'Ponle un nombre a la carpeta.');
      folder.name = name;
      folder.updatedAt = now();
      await saveDb();
      return send(res, 200, folder);
    }
    if (method === 'DELETE') {
      // Las secuencias de dentro no se borran: vuelven fuera de la carpeta.
      db.seqFolders = db.seqFolders.filter((x) => x !== folder);
      for (const e of db.exercises) if (e.folderId === id) delete e.folderId;
      await saveDb();
      return send(res, 200, { ok: true });
    }
  }

  // --- rutinas ---
  // Pestañas de rutinas: con libraryId muestran lo anclado a esa biblioteca; sin él, su propio grupo.
  if (resource === 'routine-tabs') {
    if (!id && method === 'POST') {
      const body = await readJson(req);
      const library = body.libraryId ? find('libraries', body.libraryId, 'Biblioteca') : null;
      const name = String(body.name || '').trim().slice(0, 40);
      if (!library && !name) throw fail(400, 'Ponle un nombre a la pestaña.');
      const tab = { id: newId(), ...(library ? { libraryId: library.id } : { name }), createdAt: now() };
      db.routineTabs.push(tab);
      await saveDb();
      return send(res, 201, tab);
    }
    if (id === 'order' && method === 'POST') {
      const { ids = [] } = await readJson(req);
      ids.forEach((tabId, i) => {
        const t = db.routineTabs.find((x) => x.id === tabId);
        if (t) t.order = i;
      });
      await saveDb();
      return send(res, 200, { ok: true });
    }
    const tab = find('routineTabs', id, 'Pestaña');
    if (method === 'PUT') {
      const name = String((await readJson(req)).name || '').trim().slice(0, 40);
      if (!name) throw fail(400, 'Ponle un nombre a la pestaña.');
      if (!tab.libraryId) tab.name = name;
      await saveDb();
      return send(res, 200, tab);
    }
    if (method === 'DELETE') {
      db.routineTabs = db.routineTabs.filter((x) => x !== tab);
      for (const r of [...db.routines, ...db.exercises]) if (r.tabs?.includes(id)) r.tabs = r.tabs.filter((x) => x !== id);
      await saveDb();
      return send(res, 200, { ok: true });
    }
  }

  if (resource === 'routines') {
    if (!id && method === 'POST') {
      const body = await readJson(req);
      const r = { id: newId(), name: String(body.name || 'Nueva rutina').slice(0, 80), notes: '', items: body.items || [], tableStyle: normalizeTableStyle(body.tableStyle), createdAt: now(), updatedAt: now() };
      db.routines.unshift(r);
      await saveDb();
      return send(res, 201, r);
    }
    const r = find('routines', id, 'Rutina');
    if (method === 'PUT') {
      const changes = pick(await readJson(req), ROUTINE_EDITABLE);
      if ('tableStyle' in changes) changes.tableStyle = normalizeTableStyle(changes.tableStyle);
      Object.assign(r, changes, { updatedAt: now() });
      await saveDb();
      return send(res, 200, r);
    }
    if (method === 'DELETE') {
      db.routines = db.routines.filter((x) => x !== r);
      await saveDb();
      return send(res, 200, { ok: true });
    }
  }

  send(res, 404, { error: 'Ruta no encontrada' });
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://localhost');
    const pathname = decodeURIComponent(url.pathname);

    // Solo para este ordenador: otras webs abiertas en el navegador no pueden usar la API
    // (el servidor guarda tu sesión de Instagram).
    const LOCAL = /^(https?:\/\/)?(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i;
    if (!LOCAL.test(req.headers.host || '') || (req.headers.origin && !LOCAL.test(req.headers.origin))) {
      return send(res, 403, 'Prohibido');
    }

    // Vuelta de Google tras iniciar sesión: http://127.0.0.1:PUERTO/?code=…&state=…
    const state = url.searchParams.get('state');
    if (pathname === '/' && state && google.isPendingState(state)) {
      try {
        const err = url.searchParams.get('error');
        if (err) throw new Error(err === 'access_denied' ? 'Cancelaste el inicio de sesión con Google.' : `Google respondió: ${err}`);
        await google.finishLogin(url.searchParams.get('code'), state);
        gsync.error = null;
        syncGoogle().catch(() => {});
        collab.sync().catch(() => {});
      } catch (e) {
        gsync.error = e.message;
      }
      if (DESKTOP) {
        // Se inició sesión en el navegador (Google no deja hacerlo dentro de la app): de vuelta a la ventana.
        DESKTOP.focus();
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        return res.end(`<!doctype html><meta charset="utf-8"><title>Diva Routine</title>
          <body style="font:16px system-ui;background:#f6f1ea;color:#2b2622;display:grid;place-items:center;height:90vh;margin:0">
          <div style="max-width:420px;text-align:center"><h2>${gsync.error ? 'No se pudo iniciar sesión' : 'Sesión iniciada'}</h2>
          <p>${gsync.error ? gsync.error.replace(/[<>&]/g, '') : 'Ya puedes cerrar esta pestaña y volver a Diva Routine.'}</p></div></body>`);
      }
      res.writeHead(302, { Location: globalThis.jrWeb ? `${globalThis.jrWeb.base}#/ajustes` : `http://localhost:${PORT}/#/ajustes` });
      return res.end();
    }

    if (pathname.startsWith('/api/')) {
      const parts = pathname.slice(5).split('/').filter(Boolean);
      const owner = String(req.headers['x-library-undo'] || '');
      const tracked = req.method !== 'GET' && /^(libraries|videos|copy|order|routines|cloud)$/.test(parts[0])
        && !['fetch', 'sync', 'auto', 'file', 'exercises', 'promote'].includes(parts[2] || parts[1]);
      if (/^[a-zA-Z0-9-]{1,80}$/.test(owner) && (tracked || parts[0] === 'library-undo')) {
        const execute = async () => {
          // Removing a shared root also changes membership; that cannot be restored here.
          const sharedDelete = req.method === 'DELETE' && parts[0] === 'libraries'
            && collab.info().spaces.some(sp => sp.type === 'folder' && [parts[1], ...descendantsOf(parts[1])].includes(sp.rootId));
          if (!tracked || sharedDelete) return handleApi(req, res, parts);
          const group = String(req.headers['x-library-undo-group'] || crypto.randomUUID()).slice(0, 80);
          return libraryHistory.run(owner, group, () => handleApi(req, res, parts));
        };
        const result = libraryActionChain.then(execute);
        libraryActionChain = result.catch(() => {});
        return await result;
      }
      return await handleApi(req, res, parts);
    }
    if (pathname.startsWith('/media/')) {
      const p = safeJoin(UPLOAD_DIR, pathname.slice(7));
      if (!p) return send(res, 400, 'Ruta inválida');
      // En la web, un video que no está en este aparato: directamente desde tu Drive, a trozos.
      const name = path.basename(p);
      const remoteId = WEB_LAZY && !fs.existsSync(p) && google.connected()
        && (remoteFiles.get(name)?.id || driveIdOf(db.videos.find((v) => v.source?.file === name) || {}));
      if (remoteId) {
        // Se piden siempre bytes concretos y las cabeceras se calculan aquí: el navegador no deja
        // leer Content-Range de Drive, y sin ella el reproductor no avanza.
        const size = await google.driveSize(remoteId);
        const m = /bytes=(\d*)-(\d*)/.exec(req.headers.range || '');
        let start = m?.[1] ? Number(m[1]) : 0;
        let end = m?.[2] ? Number(m[2]) : size - 1;
        if (m && !m[1] && m[2]) [start, end] = [size - Number(m[2]), size - 1];
        end = Math.min(end, size - 1);
        if (size && (start >= size || start > end)) {
          res.writeHead(416, { 'Content-Range': `bytes */${size}` });
          return res.end();
        }
        const h = { 'Content-Type': MIME[path.extname(p).toLowerCase()] || 'video/mp4', 'Accept-Ranges': 'bytes', 'Cache-Control': 'private, max-age=3600' };
        let r;
        if (!size) {
          r = await google.driveMedia(remoteId);
          res.writeHead(200, h);
        } else {
          r = await google.driveMedia(remoteId, `bytes=${start}-${end}`);
          Object.assign(h, { 'Content-Length': end - start + 1, 'Content-Range': `bytes ${start}-${end}/${size}` });
          res.writeHead(m ? 206 : 200, m ? h : { ...h, 'Content-Range': undefined, 'Content-Length': size });
        }
        return res.endBlob ? res.endBlob(r.body) : res.end(Buffer.from(await r.arrayBuffer()));
      }
      return await serveFile(req, res, p);
    }
    const p = safeJoin(PUBLIC_DIR, pathname === '/' ? 'index.html' : pathname.slice(1));
    return p ? await serveFile(req, res, p) : send(res, 400, 'Ruta inválida');
  } catch (err) {
    if (!err.status) console.error(err);
    if (!res.headersSent) send(res, err.status || 500, { error: err.message || 'Error interno' });
    else res.end();
  }
});

/** Cuando ya escucha: el puerto (la app de escritorio abre su ventana ahí). */
export const ready = new Promise((resolve, reject) => {
  server.on('error', (e) => {
    // En la app de escritorio, si el puerto está ocupado (p. ej. por la versión de desarrollo), otro libre.
    if (e.code === 'EADDRINUSE' && DESKTOP && PORT) {
      PORT = 0;
      return server.listen(0, '127.0.0.1');
    }
    reject(e);
  });
  server.listen(PORT, '127.0.0.1', () => {
    PORT = server.address().port;
    console.log(`Diva Routine en http://localhost:${PORT}`);
    resolve(PORT);
  });
});
