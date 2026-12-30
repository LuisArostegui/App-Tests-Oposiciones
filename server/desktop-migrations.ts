import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import type { PGlite } from "@electric-sql/pglite";

// Same catalogue, history table and checksum rules as script/db-migrate.mjs, which
// needs a PostgreSQL connection. The embedded database has a single owner process,
// so no advisory lock is required.
const historyTable = "opostest_schema_migrations";
const migrationNamePattern = /^\d{8}_[a-z0-9_-]+\.sql$/;

export async function migrateEmbeddedDatabase(client: PGlite, directory: string): Promise<string[]> {
  const filenames = (await readdir(directory)).filter((name) => migrationNamePattern.test(name)).sort();
  if (!filenames[0]?.endsWith("_baseline.sql")) {
    throw new Error("No existe una migración baseline versionada.");
  }

  await client.exec(`
    CREATE TABLE IF NOT EXISTS ${historyTable} (
      version text PRIMARY KEY,
      filename text NOT NULL UNIQUE,
      checksum text NOT NULL,
      applied_at timestamptz NOT NULL DEFAULT now()
    )
  `);
  const { rows: applied } = await client.query<{ version: string; checksum: string }>(
    `SELECT version, checksum FROM ${historyTable} ORDER BY version ASC`,
  );
  if (applied.length > filenames.length) {
    throw new Error("Los datos pertenecen a una versión más reciente de la aplicación.");
  }

  const newlyApplied: string[] = [];
  for (let index = 0; index < filenames.length; index += 1) {
    const filename = filenames[index]!;
    const contents = (await readFile(path.join(directory, filename), "utf8")).replace(/\r\n/g, "\n");
    const checksum = createHash("sha256").update(contents).digest("hex");
    const saved = applied[index];
    if (saved) {
      if (saved.version !== filename || saved.checksum !== checksum) {
        throw new Error(`La migración aplicada ${saved.version} no coincide con el catálogo.`);
      }
      continue;
    }
    await client.transaction(async (tx) => {
      await tx.exec(contents.replace(/^\s*(BEGIN|COMMIT);\s*$/gim, ""));
      await tx.query(
        `INSERT INTO ${historyTable} (version, filename, checksum) VALUES ($1, $2, $3)`,
        [filename, filename, checksum],
      );
    });
    newlyApplied.push(filename);
  }
  return newlyApplied;
}
