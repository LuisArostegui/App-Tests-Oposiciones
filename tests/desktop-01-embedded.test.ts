import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

// The database module is a per-process singleton, so each app run is its own process.
const runner = `
import { startDesktopServer } from "./server/desktop";
const [dataDirectory, phase, savedCookie] = process.argv.slice(1);
const server = await startDesktopServer({ dataDirectory, migrationsDirectory: "migrations", preferredPort: 0, serveClient: false });
let cookie = savedCookie ?? "";
const call = async (method, route, body, origin = server.url) => {
  const response = await fetch(server.url + route, {
    method, headers: { "content-type": "application/json", origin, cookie },
    body: body && JSON.stringify(body),
  });
  const setCookie = response.headers.get("set-cookie");
  if (setCookie) cookie = setCookie.split(";")[0];
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : null };
};
const out = { url: server.url };
if (phase === "first") {
  const credentials = { username: "escritorio", password: "clave-de-prueba" };
  out.foreign = await call("POST", "/api/auth/register", credentials, "http://evil.example");
  out.register = await call("POST", "/api/auth/register", credentials);
  out.imported = await call("POST", "/api/tests/import", { filename: "tema-1.json", content: [
    { pregunta: "¿2 + 2?", respuestas: { A: "3", B: "4" }, respuesta_correcta: "B", oposicion: "General" },
    { pregunta: "¿3 + 3?", respuestas: { A: "6", B: "7" }, respuesta_correcta: "A", oposicion: "General" },
  ] });
  if (out.imported.status !== 201) throw new Error(JSON.stringify(out));
  const questions = (await call("GET", "/api/tests/tema-1.json")).body;
  out.questions = questions;
  const ids = questions.map((question) => question.id);
  out.attempt = await call("POST", "/api/attempts", { testId: "tema-1.json", questionOrder: ids });
  const id = out.attempt.body.id;
  out.saved = await call("PUT", "/api/attempts/" + id, { expectedVersion: 0, currentIndex: 1, answers: { [ids[0]]: "B" } });
  out.finalized = await call("POST", "/api/attempts/" + id + "/finalize", { answers: { [ids[0]]: "B", [ids[1]]: "B" } });
}
out.me = await call("GET", "/api/auth/me");
out.tests = await call("GET", "/api/tests");
out.results = await call("GET", "/api/results");
out.cookie = cookie;
await server.close();
console.log("RESULT" + JSON.stringify(out));
`;

function run(...args: string[]) {
  const result = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", runner, "--", ...args], {
    encoding: "utf8",
    env: { ...process.env, DATABASE_URL: "" },
  });
  const line = result.stdout.split("\n").find((entry) => entry.startsWith("RESULT"));
  assert.ok(line, result.stderr || result.stdout);
  return JSON.parse(line.slice("RESULT".length));
}

test("embedded desktop server completes a test and keeps data and session after restart", async () => {
  const dataDirectory = await mkdtemp(path.join(tmpdir(), "opostest-desktop-"));
  try {
    const first = run(dataDirectory, "first");
    assert.match(first.url, /^http:\/\/127\.0\.0\.1:\d+$/);
    assert.equal(first.foreign.status, 403);
    assert.equal(first.register.status, 201);
    assert.equal(first.imported.status, 201, JSON.stringify(first.imported));
    assert.deepEqual(first.questions[0].answers, { A: "3", B: "4" });
    assert.equal(first.attempt.status, 201, JSON.stringify(first.attempt));
    assert.equal(first.saved.status, 200, JSON.stringify(first.saved));
    assert.equal(first.finalized.status, 200, JSON.stringify(first.finalized));
    assert.equal(first.results.body[0].score, 50);

    const second = run(dataDirectory, "second", first.cookie);
    assert.equal(second.me.body.username, "escritorio");
    assert.deepEqual(second.tests.body, first.tests.body);
    assert.deepEqual(second.results.body, first.results.body);
  } finally {
    await rm(dataDirectory, { recursive: true, force: true });
  }
});
