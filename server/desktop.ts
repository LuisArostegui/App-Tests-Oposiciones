import { randomBytes } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import path from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type { Pool } from "pg";
import * as schema from "@shared/schema";
import { createApplication } from "./app";
import { useDatabase } from "./db";
import { migrateEmbeddedDatabase } from "./desktop-migrations";
import { serveStatic } from "./static";

const host = "127.0.0.1";

export interface DesktopServerOptions {
  dataDirectory: string;
  migrationsDirectory: string;
  /** Kept stable between runs so browser storage keeps the same origin. */
  preferredPort: number;
  serveClient?: boolean;
}

export interface DesktopServer {
  url: string;
  close(): Promise<void>;
}

async function loadSessionSecret(dataDirectory: string): Promise<string> {
  const secretPath = path.join(dataDirectory, "session-secret");
  try {
    return (await readFile(secretPath, "utf8")).trim();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const secret = randomBytes(48).toString("base64url");
  await writeFile(secretPath, secret, { mode: 0o600, flag: "wx" });
  return secret;
}

function listen(server: Server, port: number): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen({ port, host }, () => {
      server.off("error", reject);
      resolve((server.address() as AddressInfo).port);
    });
  });
}

export async function startDesktopServer(options: DesktopServerOptions): Promise<DesktopServer> {
  const { dataDirectory, migrationsDirectory, preferredPort, serveClient = true } = options;
  await mkdir(dataDirectory, { recursive: true });
  const sessionSecret = await loadSessionSecret(dataDirectory);
  const client = await PGlite.create(path.join(dataDirectory, "database"));

  try {
    await migrateEmbeddedDatabase(client, migrationsDirectory);
    // Storage and the session store only use the query API shared by both drivers.
    useDatabase(
      client as unknown as Pool,
      drizzle(client, { schema }) as unknown as NodePgDatabase<typeof schema>,
    );

    // APP_URL stays unset: the origin guard then compares against the request host.
    const { app, server } = await createApplication({
      NODE_ENV: "production",
      SESSION_SECRET: sessionSecret,
      REGISTRATION_ENABLED: "true",
      REQUEST_LOGGING_ENABLED: "false",
    }, { secureSessionCookie: false });
    if (serveClient) serveStatic(app);

    const port = await listen(server, preferredPort).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "EADDRINUSE") throw error;
      return listen(server, 0);
    });

    return {
      url: `http://${host}:${port}`,
      async close() {
        const closed = new Promise<void>((resolve) => server.close(() => resolve()));
        server.closeAllConnections();
        await closed;
        await client.close();
      },
    };
  } catch (error) {
    await client.close();
    throw error;
  }
}
