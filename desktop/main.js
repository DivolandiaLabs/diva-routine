// App de escritorio (Windows): Diva Routine en su propia ventana, con el servidor dentro.
// - Los datos van en %LOCALAPPDATA%\Diva Routine (se conservan al actualizar o desinstalar).
// - El identificador de Google y la configuración de Firebase que vienen con el instalador se
//   copian ahí la primera vez (así, quien la instala ya puede iniciar sesión y compartir).
// - Se actualiza sola: mira si hay una versión publicada más nueva, la baja en segundo plano y
//   avisa (notificación de Windows y aviso en la app) para instalarla con un clic.
import { app, BrowserWindow, Notification, shell, dialog, safeStorage, webFrameMain } from 'electron';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import updaterPkg from 'electron-updater';

const { autoUpdater } = updaterPkg;
const HERE = path.dirname(fileURLToPath(import.meta.url));
const ICON = path.join(HERE, 'icon.png');
const EVERY = 3 * 3600e3; // cada cuánto se mira si hay versión nueva (y al abrir)

app.setAppUserModelId('com.divolandia.jazzrutinas'); // para las notificaciones de Windows

/** Lo que se pone en el reproductor de Spotify para que obedezca al volumen de la app. */
const SPOTIFY_VOLUME = `(() => {
  if (window.__jrVolume) return;
  window.__jrVolume = true;
  let level = 1;
  const seen = new Set();
  const apply = (m) => { try { if (Math.abs(m.volume - level) > 0.001) m.volume = level; } catch {} };
  const all = () => { document.querySelectorAll('audio, video').forEach((m) => seen.add(m)); seen.forEach(apply); };
  const play = HTMLMediaElement.prototype.play;
  HTMLMediaElement.prototype.play = function (...args) { seen.add(this); apply(this); return play.apply(this, args); };
  document.addEventListener('playing', (e) => { if (e.target instanceof HTMLMediaElement) { seen.add(e.target); apply(e.target); } }, true);
  window.addEventListener('message', (e) => {
    const d = e.data;
    if (e.source !== window.parent || !d || d.command !== 'jr-volume') return;
    level = Math.max(0, Math.min(1, Number(d.value) || 0));
    all();
  });
})();`;

if (!app.requestSingleInstanceLock()) {
  // Ya estaba abierta: se enseña esa ventana (ver 'second-instance').
  app.quit();
} else {
  start();
}

function start() {
  // ---------- dónde van los datos ----------
  const BASE = process.env.LOCALAPPDATA || app.getPath('appData');
  const HOME = process.env.JR_HOME || path.join(BASE, 'Diva Routine');
  // La app antes se llamaba «Jazz Rutinas»: sus datos se pasan a la carpeta nueva (se mueven, no se copian).
  const OLD_HOME = path.join(BASE, 'Jazz Rutinas');
  if (!process.env.JR_HOME && !fs.existsSync(HOME) && fs.existsSync(OLD_HOME)) {
    try {
      fs.renameSync(OLD_HOME, HOME);
    } catch (e) {
      dialog.showErrorBox('Diva Routine', `No pude pasar tus datos de «${OLD_HOME}» a «${HOME}» (${e.code || e.message}). Cierra cualquier otra ventana de la app y vuelve a abrirla.`);
      app.exit(1);
      return;
    }
  }
  fs.mkdirSync(HOME, { recursive: true });
  process.env.JR_LOCAL_DIR ||= path.join(HOME, 'data');
  process.env.JR_CONFIG ||= path.join(HOME, 'config.json');
  process.env.JR_GOOGLE_CLIENT ||= path.join(HOME, 'google-client.json');
  process.env.JR_FIREBASE ||= path.join(HOME, 'firebase-config.json');
  if (app.isPackaged) {
    for (const [name, target] of [['google-client.json', process.env.JR_GOOGLE_CLIENT], ['firebase-config.json', process.env.JR_FIREBASE]]) {
      const bundled = path.join(process.resourcesPath, 'config', name);
      if (fs.existsSync(bundled) && !fs.existsSync(target)) fs.copyFileSync(bundled, target);
    }
  }
  const log = (...a) => fs.appendFile(path.join(HOME, 'app.log'), `${new Date().toISOString()} ${a.join(' ')}\n`, () => {});

  let win = null;
  const show = () => {
    if (!win) return;
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
  };
  app.on('second-instance', show);

  // ---------- actualizaciones ----------
  const update = { state: 'idle', version: null, percent: 0, error: null, checkedAt: null };
  const set = (patch) => Object.assign(update, patch);
  autoUpdater.autoDownload = true;
  autoUpdater.autoInstallOnAppQuit = true; // si no se pulsa «Actualizar», se instala al cerrar
  autoUpdater.logger = { info: (m) => log('[actualizar]', m), warn: (m) => log('[actualizar] aviso:', m), error: (m) => log('[actualizar] error:', m), debug: () => {} };
  // Para probar con versiones de prueba: JR_UPDATE_URL=http://… (carpeta con latest.yml y el instalador).
  if (process.env.JR_UPDATE_URL) autoUpdater.setFeedURL({ provider: 'generic', url: process.env.JR_UPDATE_URL });

  const friendly = (e) => {
    const m = String(e?.message || e);
    if (/404|latest\.yml|No published versions|Unable to find latest version/i.test(m)) return { state: 'none', error: null, noReleases: true };
    if (/ENOTFOUND|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|net::ERR/i.test(m)) return { state: 'error', error: 'Sin conexión: se volverá a mirar más tarde.' };
    return { state: 'error', error: m.split('\n')[0].slice(0, 200) };
  };
  autoUpdater.on('checking-for-update', () => set({ state: 'checking', error: null }));
  autoUpdater.on('update-available', (i) => set({ state: 'downloading', version: i.version, percent: 0 }));
  autoUpdater.on('update-not-available', () => set({ state: 'none', checkedAt: new Date().toISOString() }));
  autoUpdater.on('download-progress', (p) => set({ percent: Math.round(p.percent) }));
  autoUpdater.on('update-downloaded', (i) => {
    set({ state: 'ready', version: i.version, percent: 100, checkedAt: new Date().toISOString() });
    notifyReady(i.version);
  });
  autoUpdater.on('error', (e) => set({ ...friendly(e), checkedAt: new Date().toISOString() }));

  async function check() {
    if (!app.isPackaged && !process.env.JR_UPDATE_URL) return set({ state: 'dev' }); // `npm run app`: sin actualizaciones
    if (['checking', 'downloading', 'ready'].includes(update.state)) return update;
    try {
      await autoUpdater.checkForUpdates();
    } catch (e) {
      set({ ...friendly(e), checkedAt: new Date().toISOString() });
    }
    return update;
  }

  function install() {
    log('[actualizar] instalando', update.version);
    // Sin preguntas (el instalador ya se aceptó la primera vez) y se vuelve a abrir al terminar.
    autoUpdater.quitAndInstall(true, true);
  }

  function notifyReady(version) {
    if (!Notification.isSupported() || process.env.JR_QUIET) return; // JR_QUIET: en las pruebas
    const n = new Notification({
      title: `Nueva versión de Diva Routine (${version})`,
      body: 'Pulsa aquí para actualizar ahora. Si no, se instalará sola al cerrar la app.',
      icon: ICON,
    });
    n.on('click', install);
    n.show();
  }

  // Lo que usa el servidor (server.js) para hablar con la ventana.
  globalThis.jrDesktop = {
    version: app.getVersion(),
    update,
    check,
    install,
    focus: show,
    // Cifrado del sistema (Windows: DPAPI) para sesiones guardadas (MEGA). Sin él, no se guardan.
    protect: safeStorage.isEncryptionAvailable()
      ? { encrypt: (t) => safeStorage.encryptString(t).toString('base64'), decrypt: (t) => safeStorage.decryptString(Buffer.from(t, 'base64')) }
      : null,
    restart: () => {
      app.relaunch();
      app.exit(0);
    },
  };

  // ---------- servidor y ventana ----------
  const serverReady = import('../server.js').then((m) => m.ready);

  // Iniciar sesión en Instagram en una ventana suya, como en la web: la contraseña se escribe en
  // instagram.com (la app no la ve); cuando la sesión está iniciada, sus cookies pasan al servidor
  // (que las guarda solo en este ordenador) y la ventana se cierra. Cada vez empieza sin sesión.
  const IG_WEB = (process.env.IG_BASE || 'https://www.instagram.com').replace(/\/$/, '');
  let igLogin = null;
  const openInstagramLogin = () => {
    if (igLogin) {
      igLogin.win.focus();
      return igLogin.done;
    }
    const partition = 'instagram-login-' + Date.now();
    const lw = new BrowserWindow({
      width: 460,
      height: 760,
      parent: win || undefined,
      title: 'Iniciar sesión en Instagram',
      icon: ICON,
      autoHideMenuBar: true,
      webPreferences: { partition, spellcheck: true },
    });
    lw.removeMenu();
    const ses = lw.webContents.session;
    // Sin «Electron» en el agente de usuario: para Instagram es un Chrome normal.
    const ua = lw.webContents.getUserAgent().replace(/\s(Electron|DivaRoutine|diva-routine)\/\S+/gi, '');
    ses.setUserAgent(ua);
    lw.webContents.setUserAgent(ua);
    lw.webContents.setWindowOpenHandler(({ url }) => {
      // Entrar con Facebook y similares: en esta misma ventana (misma sesión).
      if (/^https:\/\/([a-z0-9-]+\.)*(instagram|facebook)\.com\//i.test(url)) lw.loadURL(url);
      else if (/^https?:\/\//i.test(url)) shell.openExternal(url);
      return { action: 'deny' };
    });
    let finish;
    const done = new Promise((resolve) => (finish = resolve));
    let over = false;
    const end = (cookies) => {
      if (over) return;
      over = true;
      clearInterval(timer);
      clearTimeout(giveUp);
      igLogin = null;
      finish(cookies);
      if (!lw.isDestroyed()) lw.close();
      ses.clearStorageData().catch(() => {});
      win?.focus();
    };
    const check = async () => {
      try {
        const list = await ses.cookies.get({ url: IG_WEB + '/' });
        const jar = Object.fromEntries(list.map((c) => [c.name, c.value]));
        if (!jar.sessionid || !jar.ds_user_id) return;
        await new Promise((r) => setTimeout(r, 1200)); // deja que Instagram termine de poner el resto
        const all = await ses.cookies.get({ url: IG_WEB + '/' });
        end(all.map((c) => `${c.name}=${c.value}`).join('; '));
      } catch { /* la ventana se está cerrando */ }
    };
    const timer = setInterval(check, 1000);
    const giveUp = setTimeout(() => end(null), 20 * 60 * 1000);
    lw.on('closed', () => end(null));
    lw.loadURL(IG_WEB + '/accounts/login/');
    igLogin = { win: lw, done };
    return done;
  };
  import('../instagram.js').then((m) => m.setLoginWindow(openInstagramLogin)).catch(() => {});

  app.whenReady().then(async () => {
    let port;
    try {
      port = await serverReady;
    } catch (e) {
      dialog.showErrorBox('Diva Routine no pudo arrancar', String(e?.stack || e));
      return app.exit(1);
    }
    const origin = `http://localhost:${port}`;
    win = new BrowserWindow({
      width: 1320,
      height: 880,
      minWidth: 820,
      minHeight: 560,
      title: 'Diva Routine',
      icon: ICON,
      backgroundColor: '#f6f1ea',
      show: false,
      webPreferences: { spellcheck: false },
    });
    win.removeMenu();
    win.once('ready-to-show', () => win.show());

    // Lo de fuera (enlaces, y el inicio de sesión con Google, que Google no deja hacer dentro
    // de una app) se abre en el navegador; al terminar, el servidor trae de vuelta esta ventana.
    const openOutside = (url) => /^(https?:\/\/|mailto:)/i.test(url) && shell.openExternal(url);
    const outside = (url) => !url.startsWith(origin + '/') || url.startsWith(origin + '/api/google/login');
    win.webContents.on('will-navigate', (e, url) => {
      if (!outside(url)) return;
      e.preventDefault();
      openOutside(url);
    });
    win.webContents.on('will-redirect', (e, url) => {
      if (url.startsWith(origin + '/')) return;
      e.preventDefault();
      openOutside(url);
    });
    win.webContents.setWindowOpenHandler(({ url }) => {
      if (/^https:\/\/accounts\.spotify\.com\//i.test(url)) {
        return { action: 'allow', overrideBrowserWindowOptions: { width: 520, height: 760, parent: win, autoHideMenuBar: true, title: 'Spotify' } };
      }
      openOutside(url);
      return { action: 'deny' };
    });
    // Volumen de Spotify: su reproductor incrustado no tiene orden de volumen. En su marco se pone un
    // oyente que recibe el volumen de la app (solo de la página que lo contiene) y lo aplica a su audio.
    win.webContents.on('did-frame-finish-load', (e, isMain, processId, routingId) => {
      if (isMain) return;
      try {
        const frame = webFrameMain.fromId(processId, routingId);
        if (frame?.origin === 'https://open.spotify.com') frame.executeJavaScript(SPOTIFY_VOLUME).catch(() => {});
      } catch { /* el marco ya no está */ }
    });
    // Sin menú: F5 recarga y F12 abre las herramientas (por si hay que mirar un fallo).
    win.webContents.on('before-input-event', (e, input) => {
      if (input.type !== 'keyDown') return;
      const k = input.key.toLowerCase();
      if (k === 'f5' || (input.control && k === 'r')) {
        e.preventDefault();
        win.webContents.reload();
      } else if (k === 'f12' || (input.control && input.shift && k === 'i')) {
        e.preventDefault();
        win.webContents.toggleDevTools();
      }
    });
    // Pantalla completa de verdad (sobre la barra de tareas): en Windows, con la ventana maximizada,
    // la de la página se queda dentro del área de trabajo; se quita el maximizado mientras dura.
    let wasMaximized = false;
    win.on('enter-html-full-screen', () => {
      wasMaximized = win.isMaximized();
      if (wasMaximized) win.unmaximize();
      win.setFullScreen(true);
      // Con un video sonando, Windows a veces deja la barra de tareas encima: la ventana se pone delante de todo.
      win.setAlwaysOnTop(true, 'screen-saver');
      win.focus();
    });
    win.on('leave-html-full-screen', () => {
      win.setAlwaysOnTop(false);
      win.setFullScreen(false);
      if (wasMaximized) win.maximize();
    });
    win.on('closed', () => (win = null));
    // La app siempre con su código de ahora: nada de lo guardado de una versión anterior.
    win.webContents.session.clearCache().finally(() => win?.loadURL(origin + '/'));

    setTimeout(check, 8000);
    setInterval(check, EVERY);
  });

  app.on('window-all-closed', () => app.quit());
}
