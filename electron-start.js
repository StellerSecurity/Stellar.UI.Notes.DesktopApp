const { createUpdateStatus } = require('./desktop-update-status.cjs');
const { installPersistenceGuard } = require('./desktop-persistence.cjs');
const { createDesktopLocalization } = require('./desktop-localization.cjs');
const { app, BrowserWindow, ipcMain, shell, dialog, protocol, safeStorage } = require("electron");
const { installSessionCredentialIPC } = require('./desktop-session-credential.cjs');
const { registerRealtimeProtocol, redactRealtimeSecrets } = require('./desktop-realtime-protocol.cjs');
protocol.registerSchemesAsPrivileged([{ scheme: 'stellar-notes', privileges: {
  standard: true, secure: true, supportFetchAPI: true, corsEnabled: true
} }]);
// Mac App Store builds receive updates exclusively through Apple.
const autoUpdater = process.mas ? null : require("electron-updater").autoUpdater;
const path = require("path");
const fs = require("fs");
const os = require("os");
const https = require("https");
const crypto = require("crypto");
const yaml = require("js-yaml");
const sodium = require("libsodium-wrappers-sumo");
const { spawn } = require("child_process");

function isSafeExternalUrl(value) {
  if (typeof value !== 'string') return false;
  try { return ['https:', 'http:', 'mailto:', 'tel:'].includes(new URL(value).protocol); }
  catch { return false; }
}

let mainWindow;
let persistenceGuard;
let installingUpdate = false;
let downloadedUpdateTimer = null;
const updateStatus = createUpdateStatus(() => mainWindow);
let desktopLocalization;
const t = (key, params) => desktopLocalization.text(key, params);
const escapeUiHtml = value => String(value).replace(/[&<>"']/g, character => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[character]));
let startupUpdateCheckScheduled = false;
let mainFrameReloadAttempts = 0;

// Public key only (Ed25519)
const STELLAR_RELEASE_PUBKEY_B64 = "OGCBFiL/edNJ/hzctTN7A89YBRtBygopfmCDhLi75zs=";

const PLATFORM_UPDATE_CONFIG = {
  linux: {
    baseUrl: "https://desktopreleasesassetsprod.stellarsecurity.com/notes/linux/",
    manifestNames: ["latest-linux.yml", "latest.yml"]
  },
  win32: {
    baseUrl: "https://desktopreleasesassetsprod.stellarsecurity.com/notes/win/",
    manifestNames: ["latest.yml"]
  },
  darwin: {
    baseUrl: "https://desktopreleasesassetsprod.stellarsecurity.com/notes/mac/",
    manifestNames: ["latest-mac.yml", "latest.yml"]
  }
};

let trustedWindowsUpdateManifest = null;
if (autoUpdater) autoUpdater.autoInstallOnAppQuit = false;

if (process.platform === "win32") {
  // Cached downloads skip NsisUpdater's signature callback. Only install after
  // our final check against the independently verified Stellar manifest.
  autoUpdater.autoInstallOnAppQuit = false;
  autoUpdater.disableWebInstaller = true;
}

const APP_INDEX_PATH = path.join(
  __dirname,
  "dist/StellerPhoneNotesApp/index.html"
);

/* ================= LOGGING ================= */

function logLine(...args) {
  const line = redactRealtimeSecrets(
    `[${new Date().toISOString()}] ` +
    args
      .map((arg) => {
        if (typeof arg === "string") return arg;
        try {
          return JSON.stringify(arg);
        } catch (_) {
          return String(arg);
        }
      })
      .join(" "));

  console.log(line);

  try {
    const logDir = path.join(app.getPath("userData"), "logs");
    fs.mkdirSync(logDir, { recursive: true });
    fs.appendFileSync(path.join(logDir, "main.log"), line + "\n", "utf8");
  } catch (_) {}
}

/* ================= SMALL UI: UPDATE PROGRESS WINDOW ================= */

function createUpdateProgressWindow(parent) {
  const win = new BrowserWindow({
    width: 440,
    height: 170,
    resizable: false,
    minimizable: false,
    maximizable: false,
    modal: !!parent,
    parent: parent || undefined,
    show: false,
    backgroundColor: "#111111",
    title: t('nativeUpdating'),
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  });

  const html = `
<!doctype html>
<html>
<head>
<meta charset="utf-8" />
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline';" />
<style>
  body { margin:0; font-family: system-ui, -apple-system, Segoe UI, Roboto, Ubuntu, Cantarell, "Noto Sans", sans-serif; background:#111; color:#eee; }
  .wrap { padding:16px; }
  .title { font-size:14px; opacity:0.95; margin-bottom:10px; }
  .bar { width:100%; height:10px; background:#2a2a2a; border-radius:999px; overflow:hidden; }
  .fill { height:100%; width:0%; background:#ffffff; opacity:0.92; transition: width 80ms linear; }
  .meta { margin-top:10px; font-size:12px; opacity:0.75; display:flex; justify-content:space-between; gap:12px; }
  .left { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
  .indet .fill { width:40%; animation: slide 0.9s infinite ease-in-out; }
  @keyframes slide {
    0% { transform: translateX(-110%); }
    100% { transform: translateX(260%); }
  }
</style>
</head>
<body>
  <div class="wrap" id="root">
    <div class="title" id="phase">${escapeUiHtml(t('nativePreparing'))}</div>
    <div class="bar"><div class="fill" id="fill"></div></div>
    <div class="meta">
      <div class="left" id="detail"></div>
      <div id="pct"></div>
    </div>
  </div>

<script>
  window.__setProgress = (phase, percent, detail) => {
    document.getElementById('phase').textContent = phase || '';
    document.getElementById('detail').textContent = detail || '';
    const root = document.getElementById('root');
    const fill = document.getElementById('fill');
    const pct = document.getElementById('pct');

    if (percent === null || percent === undefined || isNaN(percent)) {
      root.classList.add('indet');
      pct.textContent = '';
      fill.style.width = '40%';
    } else {
      root.classList.remove('indet');
      const p = Math.max(0, Math.min(100, Math.floor(percent)));
      fill.style.width = p + '%';
      pct.textContent = p + '%';
    }
  };
</script>
</body>
</html>`.trim();

  win.loadURL("data:text/html;charset=utf-8," + encodeURIComponent(html));
  win.once("ready-to-show", () => win.show());
  return win;
}

function setUpdateProgress(win, phase, percent, detail) {
  if (!win || win.isDestroyed()) return;
  const safePhase = JSON.stringify(String(phase || ""));
  const safeDetail = JSON.stringify(String(detail || ""));
  const pct =
    percent === null || percent === undefined ? "null" : String(Number(percent));

  win.webContents
    .executeJavaScript(
      `window.__setProgress(${safePhase}, ${pct}, ${safeDetail});`,
      true
    )
    .catch(() => {});
}

function setMainProgress(p) {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  mainWindow.setProgressBar(p);
}

function formatMB(bytes) {
  return (bytes / (1024 * 1024)).toFixed(1) + " MB";
}

function getLinuxWindowIconPath() {
  if (process.platform !== "linux") return null;

  const packagedIcon = path.join(process.resourcesPath, "icon.png");
  if (fs.existsSync(packagedIcon)) return packagedIcon;

  const devIcon = path.join(__dirname, "icon.png");
  if (fs.existsSync(devIcon)) return devIcon;

  return null;
}

/* ================= LINUX SELF-INSTALL HELPERS ================= */

function getLinuxInstallPaths() {
  const home = os.homedir();
  return {
    appDir: path.join(home, "Applications"),
    appImagePath: path.join(home, "Applications", "stellar-notes.AppImage"),
    desktopDir: path.join(home, ".local", "share", "applications"),
    desktopFilePath: path.join(
      home,
      ".local",
      "share",
      "applications",
      "stellar-notes.desktop"
    ),
    iconDir: path.join(
      home,
      ".local",
      "share",
      "icons",
      "hicolor",
      "512x512",
      "apps"
    ),
    iconPath: path.join(
      home,
      ".local",
      "share",
      "icons",
      "hicolor",
      "512x512",
      "apps",
      "stellar-notes.png"
    )
  };
}

function ensureDirSync(dirPath) {
  fs.mkdirSync(dirPath, { recursive: true });
}

function safeRealPathSync(filePath) {
  try {
    return fs.realpathSync(filePath);
  } catch (_) {
    return path.resolve(filePath);
  }
}

function getCurrentLinuxAppImagePath() {
  if (process.platform !== "linux") return null;
  const current = process.env.APPIMAGE;
  if (!current) return null;
  if (!fs.existsSync(current)) return null;
  return current;
}

function isRunningInstalledLinuxAppImage() {
  if (process.platform !== "linux") return false;
  const currentAppImage = getCurrentLinuxAppImagePath();
  if (!currentAppImage) return false;

  const installPaths = getLinuxInstallPaths();
  return (
    safeRealPathSync(currentAppImage) === safeRealPathSync(installPaths.appImagePath)
  );
}

function tryRunDetachedCommand(command, args) {
  try {
    const child = spawn(command, args, {
      detached: true,
      stdio: "ignore"
    });
    // These menu/icon cache helpers are optional on minimal Linux desktops.
    // spawn reports a missing executable asynchronously, outside this try/catch.
    child.once("error", () => {
      logLine("Optional Linux desktop integration unavailable", { command });
    });
    child.unref();
  } catch (_) {}
}

function refreshLinuxDesktopDatabases(installPaths) {
  tryRunDetachedCommand("update-desktop-database", [installPaths.desktopDir]);
  tryRunDetachedCommand("gtk-update-icon-cache", [
    path.join(os.homedir(), ".local", "share", "icons", "hicolor")
  ]);
}

function writeLinuxDesktopFile(installPaths) {
  const desktopFile = `[Desktop Entry]
Type=Application
Name=Stellar Notes
Comment=Private notes
Exec=${installPaths.appImagePath}
TryExec=${installPaths.appImagePath}
Icon=stellar-notes
Terminal=false
Categories=Utility;Office;
StartupNotify=true
`;

  fs.writeFileSync(installPaths.desktopFilePath, desktopFile, "utf8");
  fs.chmodSync(installPaths.desktopFilePath, 0o755);
}

function installLinuxDesktopIntegration(installPaths) {
  ensureDirSync(installPaths.desktopDir);
  ensureDirSync(installPaths.iconDir);

  const runtimeIcon = getLinuxWindowIconPath();
  if (runtimeIcon && fs.existsSync(runtimeIcon)) {
    fs.copyFileSync(runtimeIcon, installPaths.iconPath);
  }

  writeLinuxDesktopFile(installPaths);
  refreshLinuxDesktopDatabases(installPaths);
}

function installCurrentLinuxAppImage() {
  const currentAppImage = getCurrentLinuxAppImagePath();
  if (!currentAppImage) {
    throw new Error("Current AppImage path not available");
  }

  const installPaths = getLinuxInstallPaths();
  ensureDirSync(installPaths.appDir);

  const tempInstallPath = `${installPaths.appImagePath}.tmp`;
  fs.copyFileSync(currentAppImage, tempInstallPath);
  fs.chmodSync(tempInstallPath, 0o755);
  fs.renameSync(tempInstallPath, installPaths.appImagePath);

  installLinuxDesktopIntegration(installPaths);

  logLine("Installed Linux AppImage", {
    from: currentAppImage,
    to: installPaths.appImagePath
  });

  return installPaths.appImagePath;
}

async function maybeOfferLinuxInstall() {
  if (process.platform !== "linux") return;
  if (!app.isPackaged) return;
  if (!getCurrentLinuxAppImagePath()) return;
  if (isRunningInstalledLinuxAppImage()) return;

  const installPaths = getLinuxInstallPaths();
  if (fs.existsSync(installPaths.appImagePath)) return;

  const choice = dialog.showMessageBoxSync(mainWindow, {
    type: "question",
    buttons: [t('nativeInstall'), t('uiLater')],
    defaultId: 0,
    cancelId: 1,
    message: t('nativeInstallQuestion'),
    detail:
      t('nativeInstallDetail')
  });

  if (choice !== 0) return;

  try {
    const installedPath = installCurrentLinuxAppImage();

    dialog.showMessageBoxSync(mainWindow, {
      type: "info",
      buttons: [t('ok')],
      defaultId: 0,
      message: t('nativeInstalled'),
      detail: t('nativeRelaunch')
    });

    spawn(installedPath, [], {
      detached: true,
      stdio: "ignore",
      env: process.env
    }).unref();

    app.quit();
  } catch (e) {
    dialog.showMessageBoxSync(mainWindow, {
      type: "error",
      buttons: [t('ok')],
      defaultId: 0,
      message: t('nativeInstallFailed'),
      detail: String(e && e.message ? e.message : e)
    });
  }
}

function replaceInstalledLinuxAppImage(downloadedAppImagePath) {
  const installPaths = getLinuxInstallPaths();
  ensureDirSync(installPaths.appDir);

  const tempInstallPath = `${installPaths.appImagePath}.tmp`;
  fs.copyFileSync(downloadedAppImagePath, tempInstallPath);
  fs.chmodSync(tempInstallPath, 0o755);
  fs.renameSync(tempInstallPath, installPaths.appImagePath);

  installLinuxDesktopIntegration(installPaths);

  logLine("Updated installed Linux AppImage", {
    downloadedAppImagePath,
    installedPath: installPaths.appImagePath
  });

  return installPaths.appImagePath;
}

/* ================= NETWORK HELPERS ================= */

function httpsGetBuffer(urlToGet) {
  return new Promise((resolve, reject) => {
    https
      .get(
        urlToGet,
        { headers: { "User-Agent": "StellarNotesUpdater/1.0" } },
        (res) => {
          if (res.statusCode !== 200) {
            reject(new Error(`GET ${urlToGet} failed: ${res.statusCode}`));
            res.resume();
            return;
          }

          const chunks = [];
          res.on("data", (d) => chunks.push(d));
          res.on("end", () => resolve(Buffer.concat(chunks)));
        }
      )
      .on("error", reject);
  });
}

function httpsDownloadToFileWithProgress(urlToGet, outPath, onProgress) {
  return new Promise((resolve, reject) => {
    const file = fs.createWriteStream(outPath, { mode: 0o600 });

    https
      .get(
        urlToGet,
        { headers: { "User-Agent": "StellarNotesUpdater/1.0" } },
        (res) => {
          if (res.statusCode !== 200) {
            reject(new Error(`GET ${urlToGet} failed: ${res.statusCode}`));
            res.resume();
            return;
          }

          const total = parseInt(res.headers["content-length"] || "0", 10);
          let transferred = 0;

          res.on("data", (chunk) => {
            transferred += chunk.length;
            if (onProgress) onProgress({ transferred, total });
          });

          res.pipe(file);
          file.on("finish", () => file.close(resolve));
          res.on("error", reject);
        }
      )
      .on("error", (err) => {
        try {
          fs.unlinkSync(outPath);
        } catch (_) {}
        reject(err);
      });
  });
}

function normalizeUrl(base, maybeRelative) {
  if (!maybeRelative) throw new Error("Missing url");
  if (
    maybeRelative.startsWith("http://") ||
    maybeRelative.startsWith("https://")
  ) {
    return maybeRelative;
  }
  return base.replace(/\/+$/, "/") + maybeRelative.replace(/^\/+/, "");
}

function getPlatformUpdateConfig(platform = process.platform) {
  const config = PLATFORM_UPDATE_CONFIG[platform];
  if (!config) {
    throw new Error(`Unsupported update platform: ${platform}`);
  }
  return config;
}

function getUpdateBaseUrl(platform = process.platform) {
  return getPlatformUpdateConfig(platform).baseUrl;
}

function getManifestNames(platform = process.platform) {
  return getPlatformUpdateConfig(platform).manifestNames;
}

/* ================= CRYPTO HELPERS ================= */

function sha512Base64(filePath) {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash("sha512");
    const s = fs.createReadStream(filePath);
    s.on("data", (d) => h.update(d));
    s.on("end", () => resolve(h.digest("base64")));
    s.on("error", reject);
  });
}

function compareVersions(a, b) {
  const pa = String(a)
    .split(".")
    .map((n) => parseInt(n, 10) || 0);
  const pb = String(b)
    .split(".")
    .map((n) => parseInt(n, 10) || 0);

  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const da = pa[i] || 0;
    const db = pb[i] || 0;
    if (da > db) return 1;
    if (da < db) return -1;
  }

  return 0;
}

function parseElectronBuilderYaml(manifestText) {
  const doc = yaml.load(manifestText);
  if (!doc || typeof doc !== "object") throw new Error("Invalid manifest YAML");

  const version = doc.version;
  const files = doc.files;

  if (!version) throw new Error("Manifest missing version");
  if (!Array.isArray(files) || files.length < 1) {
    throw new Error("Manifest missing files[]");
  }

  const file = files[0];
  if (!file.url) throw new Error("Manifest file missing url");
  if (!file.sha512) throw new Error("Manifest file missing sha512");

  return { version, fileUrl: file.url, sha512Base64: file.sha512 };
}

async function verifyManifestOrThrow(manifestBytes, sigB64) {
  await sodium.ready;

  const pk = Buffer.from(STELLAR_RELEASE_PUBKEY_B64, "base64");
  if (pk.length !== 32) {
    throw new Error(`Bad public key length: ${pk.length} bytes (expected 32)`);
  }

  const sig = Buffer.from(sigB64.trim(), "base64");
  const ok = sodium.crypto_sign_verify_detached(sig, manifestBytes, pk);
  if (!ok) throw new Error("Manifest signature verification failed");
}

async function fetchSignedManifest(progressWin = null, platform = process.platform) {
  let lastErr = null;
  const updateBaseUrl = getUpdateBaseUrl(platform);
  const manifestNames = getManifestNames(platform);

  for (const name of manifestNames) {
    const manifestUrl = normalizeUrl(updateBaseUrl, name);
    const sigUrl = manifestUrl + ".sig";

    try {
      setUpdateProgress(progressWin, t('nativeFetchingManifest'), null, name);
      const manifestBytes = await httpsGetBuffer(manifestUrl);

      setUpdateProgress(
        progressWin,
        t('nativeFetchingSignature'),
        null,
        `${name}.sig`
      );
      const sigText = (await httpsGetBuffer(sigUrl)).toString("utf8");

      setUpdateProgress(progressWin, t('nativeVerifyingSignature'), null, "");
      await verifyManifestOrThrow(manifestBytes, sigText);

      return { manifestBytes, manifestUrl, manifestName: name, updateBaseUrl };
    } catch (e) {
      lastErr = e;
      logLine("Signed manifest fetch failed", {
        name,
        error: String(e && e.message ? e.message : e)
      });
    }
  }

  throw lastErr || new Error("Failed to fetch signed manifest");
}

/* ================= SECURE LINUX UPDATE FLOW ================= */

async function secureLinuxUpdateFlow() {
  if (process.platform !== "linux") return;
  if (!app.isPackaged) return;
  if (!process.env.APPIMAGE) return;

  let progressWin = null;

  try {
    const { manifestBytes } = await fetchSignedManifest(null);
    const manifestText = manifestBytes.toString("utf8");
    const {
      version: remoteVersion,
      fileUrl,
      sha512Base64: expectedSha512
    } = parseElectronBuilderYaml(manifestText);

    const localVersion = app.getVersion();

    if (compareVersions(remoteVersion, localVersion) <= 0) {
      logLine("Linux update check: already up to date", {
        localVersion,
        remoteVersion
      });
      return;
    }

    updateStatus.set('downloading');
    setUpdateProgress(progressWin, t('nativePreparingDownload'), null, "");
    setMainProgress(0.01);

    const fullFileUrl = normalizeUrl(getUpdateBaseUrl("linux"), fileUrl);
    const updatesDir = path.join(app.getPath("userData"), "updates");
    fs.mkdirSync(updatesDir, { recursive: true });

    const outPath = path.join(
      updatesDir,
      `StellarPrivateNotes-${remoteVersion}.AppImage`
    );

    await httpsDownloadToFileWithProgress(
      fullFileUrl,
      outPath,
      ({ transferred, total }) => {
        if (total && total > 0) {
          const pct = (transferred / total) * 100;
          updateStatus.set('downloading', pct);
          setUpdateProgress(
            progressWin,
            t('nativeDownloadingUpdate'),
            pct,
            `${formatMB(transferred)} / ${formatMB(total)}`
          );
          setMainProgress(
            Math.max(0.01, Math.min(0.99, transferred / total))
          );
        } else {
          setUpdateProgress(
            progressWin,
            t('nativeDownloadingUpdate'),
            null,
            `${formatMB(transferred)}`
          );
          setMainProgress(0.15);
        }
      }
    );

    updateStatus.set('verifying');
    setUpdateProgress(progressWin, t('nativeVerifyingDownload'), null, "SHA-512");
    setMainProgress(0.99);

    const actualSha512 = await sha512Base64(outPath);
    if (actualSha512 !== expectedSha512) {
      try {
        fs.unlinkSync(outPath);
      } catch (_) {}
      throw new Error("Downloaded AppImage sha512 mismatch");
    }

    updateStatus.set('installing');
    if (!persistenceGuard || !await persistenceGuard.prepareForUpdate()) throw new Error('Local notes could not be flushed before updating.');
    fs.chmodSync(outPath, 0o755);

    let launchPath = outPath;

    try {
      if (fs.existsSync(getLinuxInstallPaths().appImagePath) || isRunningInstalledLinuxAppImage()) {
        launchPath = replaceInstalledLinuxAppImage(outPath);
      }
    } catch (e) {
      logLine("Failed to replace installed Linux AppImage, falling back to downloaded file", {
        error: String(e && e.message ? e.message : e)
      });
    }

    setUpdateProgress(progressWin, t('nativeLaunchingUpdate'), 100, "");
    setMainProgress(-1);

    logLine("Launching Linux AppImage", { launchPath, remoteVersion });
    spawn(launchPath, [], {
      detached: true,
      stdio: "ignore",
      env: process.env
    }).unref();

    app.quit();
  } catch (error) {
    persistenceGuard?.cancelUpdate();
    updateStatus.set('error');
    throw error;
  } finally {
    setMainProgress(-1);
    try {
      if (progressWin && !progressWin.isDestroyed()) progressWin.close();
    } catch (_) {}
  }
}


/* ================= SECURE WINDOWS UPDATE PREFLIGHT ================= */

async function secureWindowsUpdatePreflight() {
  if (process.platform !== "win32") return false;
  if (!app.isPackaged) return false;

  const { manifestBytes, manifestUrl } = await fetchSignedManifest(null, "win32");
  const manifestText = manifestBytes.toString("utf8");
  const {
    version: remoteVersion,
    fileUrl,
    sha512Base64: expectedSha512
  } = parseElectronBuilderYaml(manifestText);

  const localVersion = app.getVersion();

  trustedWindowsUpdateManifest = {
    remoteVersion,
    localVersion,
    fileUrl,
    expectedSha512,
    manifestUrl
  };

  if (compareVersions(remoteVersion, localVersion) <= 0) {
    logLine("Windows update check: signed manifest verified, already up to date", {
      localVersion,
      remoteVersion,
      manifestUrl
    });
    return true;
  }

  logLine("Windows update check: signed manifest verified, update available", {
    localVersion,
    remoteVersion,
    fileUrl,
    manifestUrl
  });

  return true;
}

async function verifyDownloadedWindowsUpdate(_publisherName, installerPath) {
  if (process.platform !== "win32") return null;

  if (!trustedWindowsUpdateManifest || !trustedWindowsUpdateManifest.expectedSha512) {
    return "Stellar Windows OTA rejected: no signed update manifest was verified before download.";
  }

  if (!installerPath || !fs.existsSync(installerPath)) {
    return "Stellar Windows OTA rejected: downloaded installer path is missing.";
  }

  try {
    const actualSha512 = await sha512Base64(installerPath);

    if (actualSha512 !== trustedWindowsUpdateManifest.expectedSha512) {
      return "Stellar Windows OTA rejected: installer sha512 does not match the Stellar-signed manifest.";
    }

    logLine("Windows downloaded update verified against Stellar-signed manifest", {
      installerPath,
      remoteVersion: trustedWindowsUpdateManifest.remoteVersion,
      fileUrl: trustedWindowsUpdateManifest.fileUrl
    });

    return null;
  } catch (e) {
    return `Stellar Windows OTA rejected: ${String(e && e.message ? e.message : e)}`;
  }
}

async function installDownloadedUpdate(info) {
  if (process.mas || !autoUpdater) return;
  if (installingUpdate) return;
  installingUpdate = true;
  updateStatus.set('verifying');
  try {
    if (process.platform === "win32") {
      if (!trustedWindowsUpdateManifest || info?.version !== trustedWindowsUpdateManifest.remoteVersion ||
          info.packages != null || !info.downloadedFile || info.downloadedFile !== autoUpdater.installerPath) {
        throw new Error("Windows OTA rejected: downloaded update does not match the verified release.");
      }
      const error = await verifyDownloadedWindowsUpdate(null, info.downloadedFile);
      if (error) throw new Error(error);
      if (info.downloadedFile !== autoUpdater.installerPath) {
        throw new Error("Windows OTA rejected: installer changed during verification.");
      }
    }
    updateStatus.set('installing');
    if (!persistenceGuard || !await persistenceGuard.prepareForUpdate()) {
      throw new Error('Local notes could not be flushed before updating.');
    }
    if (!installingUpdate) { persistenceGuard.cancelUpdate(); return; }
    logLine("AutoUpdater: quitAndInstall");
    autoUpdater.quitAndInstall();
  } catch (error) {
    installingUpdate = false;
    persistenceGuard?.cancelUpdate();
    updateStatus.set('error');
    logLine("AutoUpdater installation refused", { error: String(error?.message || error) });
  }
}

/* ================= APP SHELL HELPERS ================= */

function loadMainApp() {
  if (!mainWindow || mainWindow.isDestroyed()) return;

  logLine("Loading renderer entry", { APP_INDEX_PATH });

  if (!fs.existsSync(APP_INDEX_PATH)) {
    const message = `Renderer entry not found:\n${APP_INDEX_PATH}`;
    logLine("Renderer entry missing", { APP_INDEX_PATH });
    dialog.showErrorBox("App load failed", message);
    return;
  }

  mainWindow
    .loadFile(APP_INDEX_PATH)
    .then(() => {
      logLine("Renderer entry loaded");
    })
    .catch((err) => {
      logLine("Failed to load renderer entry", {
        error: String(err && err.message ? err.message : err)
      });
    });
}

function scheduleStartupUpdateCheck() {
  if (process.mas) return;
  if (startupUpdateCheckScheduled) return;
  startupUpdateCheckScheduled = true;

  setTimeout(async () => {
    try {
      if (process.platform === "linux") {
        logLine("Starting Linux secure update flow");
        await secureLinuxUpdateFlow();
        return;
      }

      if (!app.isPackaged) {
        logLine("Skipping auto update check because app is not packaged");
        return;
      }

      // Local test bundles have no updater feed and must not download releases.
      if (!fs.existsSync(path.join(process.resourcesPath, 'app-update.yml'))) return;

      if (process.platform === "win32") {
        logLine("Starting Windows secure update preflight");
        autoUpdater.verifyUpdateCodeSignature = verifyDownloadedWindowsUpdate;
        await secureWindowsUpdatePreflight();
        logLine("Starting Windows update check after Stellar signature preflight");
        await autoUpdater.checkForUpdatesAndNotify({title: t('nativeUpdateDownloaded'), body: t('nativeUpdateReady')});
        return;
      }

      if (process.platform === "darwin") {
        logLine("Starting macOS update check");
        await autoUpdater.checkForUpdatesAndNotify({title: t('nativeUpdateDownloaded'), body: t('nativeUpdateReady')});
        return;
      }

      logLine("No update flow configured for platform", {
        platform: process.platform
      });
    } catch (e) {
      logLine("Startup update check failed", {
        error: String(e && e.message ? e.message : e)
      });

      updateStatus.set('error');
    }
  }, 4000);
}

function normalizeLocalPathname(pathname) {
  let decoded = decodeURIComponent(pathname || "");
  if (process.platform === "win32" && decoded.startsWith("/")) {
    decoded = decoded.slice(1);
  }
  return path.normalize(decoded);
}

function installNavigationGuards() {
  if (!mainWindow || mainWindow.isDestroyed()) return;

  const expectedIndexPath = path.normalize(APP_INDEX_PATH);

  mainWindow.webContents.on("will-navigate", (event, navigationUrl) => {
    try {
      const parsed = new URL(navigationUrl);

      if (parsed.protocol !== "file:") {
        event.preventDefault();
        if (isSafeExternalUrl(navigationUrl)) void shell.openExternal(navigationUrl).catch(() => {});
        return;
      }
      if (parsed.protocol === "file:") {
        const targetPath = normalizeLocalPathname(parsed.pathname);

        if (targetPath !== expectedIndexPath) {
          event.preventDefault();
          logLine("Prevented full file navigation, reloading app shell instead", {
            navigationUrl,
            targetPath,
            expectedIndexPath
          });
          loadMainApp();
        }
      }
    } catch (e) {
      logLine("Navigation guard error", {
        error: String(e && e.message ? e.message : e)
      });
    }
  });

  mainWindow.webContents.on(
    "did-fail-load",
    (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
      logLine("did-fail-load", {
        errorCode,
        errorDescription,
        validatedURL,
        isMainFrame
      });

      if (isMainFrame && validatedURL && validatedURL.startsWith("file://")) {
        if (mainFrameReloadAttempts < 1) {
          mainFrameReloadAttempts += 1;

          setTimeout(() => {
            if (mainWindow && !mainWindow.isDestroyed()) {
              logLine("Reloading app shell after did-fail-load", {
                attempt: mainFrameReloadAttempts
              });
              loadMainApp();
            }
          }, 300);
        } else if (mainWindow && !mainWindow.isDestroyed()) {
          logLine("Main frame load failed after retry, forcing window visible");
          mainWindow.show();
        }
      }
    }
  );

  mainWindow.webContents.on("render-process-gone", (_event, details) => {
    logLine("render-process-gone", details);
  });

  mainWindow.webContents.on("did-finish-load", () => {
    mainFrameReloadAttempts = 0;
    logLine("did-finish-load");
  });

  mainWindow.webContents.on("did-navigate", (_event, navigationUrl) => {
    logLine("did-navigate", { navigationUrl });
  });

  mainWindow.webContents.on(
    "console-message",
    (_event, level, message, line, sourceId) => {
      logLine("renderer-console", { level, message, line, sourceId });
    }
  );

  app.on("child-process-gone", (_event, details) => {
    logLine("child-process-gone", details);
  });

  app.on("render-process-gone", (_event, _webContents, details) => {
    logLine("app-render-process-gone", details);
  });
}

/* ================= WINDOW / APP ================= */

function createWindow() {
  const windowOptions = {
    width: 1024,
    height: 768,
    minWidth: 1024,
    minHeight: 640,
    show: false,
    backgroundColor: "#F6F6FD",
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  };

  const linuxWindowIcon = getLinuxWindowIconPath();
  if (linuxWindowIcon) {
    windowOptions.icon = linuxWindowIcon;
    logLine("Using Linux window icon", { linuxWindowIcon });
  }

  mainWindow = new BrowserWindow(windowOptions);
  persistenceGuard = installPersistenceGuard(mainWindow,ipcMain,app);

  let didShowWindow = false;
  const showMainWindow = (reason) => {
    if (!mainWindow || mainWindow.isDestroyed() || didShowWindow) return;
    didShowWindow = true;
    logLine("Showing main window", { reason });
    mainWindow.show();
  };

  installNavigationGuards();
  loadMainApp();

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (isSafeExternalUrl(url)) void shell.openExternal(url).catch(() => {});
    return { action: "deny" };
  });

  mainWindow.once("ready-to-show", () => {
    showMainWindow("ready-to-show");
  });

  mainWindow.webContents.once("did-finish-load", () => {
    showMainWindow("did-finish-load");
  });

  setTimeout(() => {
    showMainWindow("timeout-fallback");
  }, 1500);

  setTimeout(() => {
    maybeOfferLinuxInstall().catch((e) => {
      logLine("Linux install prompt failed", {
        error: String(e && e.message ? e.message : e)
      });
    });
  }, 1200);

  scheduleStartupUpdateCheck();

  mainWindow.on("closed", () => {
    mainWindow = null;
  });
}

/* ================= OTA EVENTS (Win/mac only) ================= */

if (autoUpdater && process.platform !== "linux") {
  autoUpdater.on("checking-for-update", () =>
    logLine("AutoUpdater: checking-for-update")
  );
  autoUpdater.on("update-available", (info) => {
    updateStatus.set('downloading');
    logLine("AutoUpdater: update-available", info);
  });
  autoUpdater.on("update-not-available", (info) => {
    updateStatus.set('idle');
    logLine("AutoUpdater: update-not-available", info);
  });
  autoUpdater.on("download-progress", (progressObj) => {
    updateStatus.set('downloading', progressObj.percent);
    logLine("AutoUpdater: download-progress", {
      percent: progressObj.percent,
      transferred: progressObj.transferred,
      total: progressObj.total,
      bytesPerSecond: progressObj.bytesPerSecond
    });
  });
  autoUpdater.on("error", (err) => {
    clearTimeout(downloadedUpdateTimer); downloadedUpdateTimer = null;
    installingUpdate = false;
    persistenceGuard?.cancelUpdate();
    updateStatus.set('error');
    logLine("AutoUpdater error", { error: String(err && err.message ? err.message : err) });
  });
  autoUpdater.on("update-downloaded", (info) => {
    updateStatus.set('verifying');
    logLine("AutoUpdater: update-downloaded", info);
    clearTimeout(downloadedUpdateTimer);
    downloadedUpdateTimer = setTimeout(() => {
      downloadedUpdateTimer = null;
      void installDownloadedUpdate(info);
    }, 1500);
  });
}

/* ================= IPC ================= */

installSessionCredentialIPC(ipcMain, () => mainWindow, safeStorage);

ipcMain.handle('stellar-get-update-status', (event) => {
  if (!mainWindow || event.sender !== mainWindow.webContents || event.senderFrame !== mainWindow.webContents.mainFrame) return null;
  return updateStatus.snapshot();
});

ipcMain.handle("app-version", () => app.getVersion());

ipcMain.on("open-external", (_event, urlToOpen) => {
  if (isSafeExternalUrl(urlToOpen)) {
    shell.openExternal(urlToOpen).catch((err) => {
      logLine("Failed to open external URL", {
        error: String(err && err.message ? err.message : err),
        urlToOpen
      });
    });
  }
});

ipcMain.on('set-app-language', (event, preference) => {
  // Accept only the trusted main frame and a fixed language identifier.
  if (!desktopLocalization || !mainWindow || event.sender !== mainWindow.webContents || event.senderFrame !== mainWindow.webContents.mainFrame) return;
  desktopLocalization.setPreference(preference);
});

app.whenReady().then(() => {
  desktopLocalization = createDesktopLocalization(app);
  registerRealtimeProtocol(protocol);
  logLine("App ready", {
    version: app.getVersion(),
    platform: process.platform,
    packaged: app.isPackaged
  });
  createWindow();
});

app.on("activate", () => {
  if (BrowserWindow.getAllWindows().length === 0) createWindow();
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});
