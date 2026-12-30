const path = require("node:path");
const { appendFileSync } = require("node:fs");
const { app, BrowserWindow, dialog, shell } = require("electron");

if (process.platform === "win32") app.setAppUserModelId("es.opostest.pro");

const root = path.resolve(__dirname, "..");
let desktopServer;
let mainWindow;
let quitting = false;

// Lets the smoke test use a disposable profile instead of the user's data.
if (process.env.OPOSTEST_USER_DATA) app.setPath("userData", process.env.OPOSTEST_USER_DATA);

// Keep diagnostics outside the database. SQL errors can contain private values.
function logFailure(stage, error) {
  console.error(stage, error);
  const code = error?.code ?? error?.name ?? "unknown";
  const location = error?.stack?.split("\n").find(line => line.trim().startsWith("at ")) ?? "";
  try {
    appendFileSync(path.join(app.getPath("userData"), "desktop.log"),
      `${new Date().toISOString()} v${app.getVersion()} ${stage} ${code} ${location}\n`);
  } catch (logError) {
    console.error(logError);
  }
}

function isExternalWebUrl(url) {
  return /^https?:\/\//.test(url) && new URL(url).origin !== new URL(desktopServer.url).origin;
}

async function openWindow() {
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 860,
    minWidth: 420,
    minHeight: 600,
    title: "OposTest Pro",
    icon: path.join(root, "dist", "public", "favicon.png"),
    autoHideMenuBar: true,
    show: false,
    webPreferences: {
      preload: path.join(__dirname, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  mainWindow.once("ready-to-show", () => mainWindow?.show());
  mainWindow.on("closed", () => { mainWindow = undefined; });
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (isExternalWebUrl(url)) void shell.openExternal(url);
    return { action: "deny" };
  });
  mainWindow.webContents.on("will-navigate", (event, url) => {
    if (new URL(url).origin !== new URL(desktopServer.url).origin) event.preventDefault();
  });
  // Electron silently cancels the close when the page has unsaved answers.
  mainWindow.webContents.on("will-prevent-unload", (event) => {
    const choice = dialog.showMessageBoxSync(mainWindow, {
      type: "warning",
      message: "Hay respuestas sin guardar",
      detail: "Si sales ahora, se perderán los últimos cambios.",
      buttons: ["Seguir en el test", "Salir sin guardar"],
      defaultId: 0,
      cancelId: 0,
    });
    if (choice === 1) event.preventDefault();
  });
  await mainWindow.loadURL(desktopServer.url);
}

async function start() {
  await app.whenReady();
  const { startDesktopServer } = require(path.join(root, "dist", "desktop.cjs"));
  desktopServer = await startDesktopServer({
    dataDirectory: path.join(app.getPath("userData"), "data"),
    migrationsDirectory: path.join(root, "migrations"),
    preferredPort: 47831,
  });
  await openWindow();
}

// The embedded database admits a single process.
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on("second-instance", () => {
    if (!mainWindow) return;
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.focus();
  });
  app.on("window-all-closed", () => app.quit());
  app.on("will-quit", (event) => {
    if (quitting || !desktopServer) return;
    event.preventDefault();
    quitting = true;
    desktopServer.close()
      .catch((error) => logFailure("Cierre", error))
      // Electron ignores a second app.quit() here; windows are already closed.
      .finally(() => app.exit(0));
  });
  start().catch((error) => {
    logFailure("Arranque", error);
    dialog.showErrorBox("OposTest Pro no se pudo iniciar", error instanceof Error ? error.message : String(error));
    app.quit();
  });
}
