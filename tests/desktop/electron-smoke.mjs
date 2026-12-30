// Drives the real Electron window with a disposable profile. Requires `npm run build`.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { _electron as electron, expect } from "@playwright/test";

const executablePath = process.argv[2];
const userData = await mkdtemp(path.join(tmpdir(), "opostest-electron-"));
const env = { ...process.env, OPOSTEST_USER_DATA: userData };
delete env.DATABASE_URL;
delete env.ELECTRON_RUN_AS_NODE;

let running;

async function close(app) {
  const exited = new Promise((resolve) => app.process().once("exit", resolve));
  void app.close().catch(() => {});
  const timeout = new Promise((_, reject) => setTimeout(reject, 10_000, new Error("La aplicación no se cerró")).unref());
  assert.equal(await Promise.race([exited, timeout]), 0);
}

async function launch(expectedText) {
  const startedAt = performance.now();
  const app = await electron.launch({
    ...(executablePath ? { executablePath, cwd: path.dirname(executablePath) } : { args: ["."] }),
    env,
  });
  running = app;
  assert.equal(await app.evaluate(({ app }) => app.isPackaged), Boolean(executablePath));
  assert.equal(await app.evaluate(({ app }) => app.getPath("userData")), userData);
  if (executablePath) {
    const name = await app.evaluate(({ app }) => app.getName());
    assert.equal(name, "OposTest Pro");
  }
  const page = await app.firstWindow();
  page.setDefaultTimeout(10_000);
  await expect(page.getByText(expectedText).first()).toBeVisible({ timeout: 20_000 });
  await expect(page.getByTestId("connection-status-overlay")).toHaveCount(0);
  assert.equal(await page.evaluate(() => navigator.serviceWorker.getRegistrations().then(list => list.length)), 0);
  for (const family of ["Inter Variable", "Outfit Variable"]) {
    const loaded = await page.evaluate(async (name) => {
      const fonts = await document.fonts.load(`16px "${name}"`, "España");
      return fonts.length > 0 && fonts.every(font => font.status === "loaded");
    }, family);
    assert.ok(loaded, family);
  }
  return { app, page, elapsed: Math.round(performance.now() - startedAt) };
}

try {
  const first = await launch("Iniciar Sesión");
  console.log(`Primer arranque (crea la base): ${first.elapsed} ms`);
  let { page } = first;
  assert.match(page.url(), /^http:\/\/127\.0\.0\.1:\d+\//);
  await page.addInitScript(() => Object.defineProperty(navigator, "onLine", { get: () => false }));
  await page.goto(new URL("/register", page.url()).href);
  await expect(page.getByTestId("connection-status-overlay")).toHaveCount(0);
  await page.getByTestId("input-username").fill("escritorio");
  await page.getByTestId("input-password").fill("clave-de-prueba");
  await page.getByTestId("input-confirm-password").fill("clave-de-prueba");
  await page.getByTestId("button-register").click();
  await expect(page.getByText("Tu Biblioteca")).toBeVisible();

  await page.getByRole("button", { name: "Importar JSON Local" }).click();
  await page.getByLabel("Selecciona archivo .json").setInputFiles({
    name: "tema-1.json",
    mimeType: "application/json",
    buffer: Buffer.from(JSON.stringify([
      { pregunta: "¿Cuánto es 2 + 2?", respuestas: { A: "Tres", B: "Cuatro" }, respuesta_correcta: "B" },
    ])),
  });
  await page.getByRole("button", { name: "Importar Archivo" }).click();
  await page.getByTestId("link-test-tema-1.json").click();
  await page.getByTestId("button-start-test").click();
  await page.getByRole("button", { name: /Cuatro/ }).click();
  await page.getByTestId("button-finish").click();
  await expect(page.getByText("Has respondido 1 de 1 correctamente.")).toBeVisible();
  await close(first.app);

  const second = await launch("Tu Biblioteca");
  console.log(`Segundo arranque (sesión iniciada): ${second.elapsed} ms`);
  page = second.page;
  await expect(page.getByTestId("link-test-tema-1.json")).toBeVisible();
  const results = await page.evaluate(() => fetch("/api/results").then((response) => response.json()));
  assert.equal(results.length, 1);
  assert.equal(results[0].score, 100);
  if (process.env.OPOSTEST_SCREENSHOT) await page.screenshot({ path: process.env.OPOSTEST_SCREENSHOT });
  // Fail the autosave so the close guard is deterministic.
  await page.getByTestId("link-test-tema-1.json").click();
  await page.getByTestId("button-start-test").click();
  await page.route("**/api/attempts/*", async route => {
    if (route.request().method() === "PUT") await route.abort();
    else await route.continue();
  });
  await page.getByRole("button", { name: /Cuatro/ }).click();
  await expect(page.getByTestId("attempt-save-status")).toContainText("No se pudo guardar");
  // Exercise the real beforeunload handler and both choices without a native modal in CI.
  const message = await second.app.evaluate(({ BrowserWindow, dialog }) => new Promise(resolve => {
    dialog.showMessageBoxSync = (_window, options) => {
      resolve(options.message);
      return 0;
    };
    BrowserWindow.getAllWindows()[0].close();
  }));
  assert.equal(message, "Hay respuestas sin guardar");
  await expect(page.getByTestId("attempt-save-status")).toBeVisible();
  await second.app.evaluate(({ dialog }) => { dialog.showMessageBoxSync = () => 1; });
  await close(second.app);
  console.log("Prueba de escritorio correcta");
} catch (error) {
  // A window left open would keep this process alive and hide the failure.
  running?.process().kill("SIGKILL");
  throw error;
} finally {
  await rm(userData, { recursive: true, force: true, maxRetries: 5 });
}
