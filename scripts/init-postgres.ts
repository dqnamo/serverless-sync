import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "pg";

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const workspaceRoot = path.join(scriptDir, "..");
const connectionString =
  process.env.SYNC_DATABASE_URL ??
  process.env.DATABASE_URL ??
  process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_SYNC_DATABASE ??
  (await readLocalDevConnectionString()) ??
  (await readWranglerLocalConnectionString());

if (!connectionString) {
  throw new Error(
    "Set SYNC_DATABASE_URL, DATABASE_URL, or CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_SYNC_DATABASE before running db:init:postgres.",
  );
}

const migrationsPath = path.join(
  workspaceRoot,
  "app",
  "lib",
  "sync",
  "server",
  "drizzle",
  "postgres-migrations",
);
const client = new Client({ connectionString });

await client.connect();

try {
  await ensureSchemaVersionsTable(client);
  const pendingMigrations = await getPendingMigrations(client, migrationsPath);

  for (const migration of pendingMigrations) {
    const sql = await readFile(path.join(migrationsPath, migration), "utf8");

    await client.query("begin");

    try {
      await client.query(sql);
      await client.query(
        `insert into schema_versions (name, version, updated_at)
         values ($1, $2, $3)
         on conflict (name) do update set
           version = excluded.version,
           updated_at = excluded.updated_at`,
        ["postgres_schema", migration, Date.now()],
      );
      await client.query("commit");
      console.log(`[serverless-sync] applied Postgres migration ${migration}`);
    } catch (error) {
      await client.query("rollback");
      throw error;
    }
  }

  if (pendingMigrations.length === 0) {
    console.log("[serverless-sync] Postgres schema already up to date");
  }
} finally {
  await client.end();
}

async function readLocalDevConnectionString(): Promise<string | null> {
  const devVarsPath = path.join(workspaceRoot, ".dev.vars");

  try {
    const contents = await readFile(devVarsPath, "utf8");

    for (const line of contents.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) {
        continue;
      }

      const separatorIndex = trimmed.indexOf("=");
      if (separatorIndex === -1) {
        continue;
      }

      const key = trimmed.slice(0, separatorIndex).trim();
      const value = trimmed.slice(separatorIndex + 1).trim();
      if (
        key === "CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_SYNC_DATABASE"
      ) {
        return value;
      }
    }
  } catch {
    return null;
  }

  return null;
}

async function readWranglerLocalConnectionString(): Promise<string | null> {
  const wranglerConfigPaths = [
    path.join(workspaceRoot, "workers", "db-connector", "wrangler.toml"),
    path.join(workspaceRoot, "wrangler.toml"),
  ];

  for (const wranglerConfigPath of wranglerConfigPaths) {
    try {
      const contents = await readFile(wranglerConfigPath, "utf8");
      const match = contents.match(/localConnectionString\s*=\s*"([^"]+)"/);
      if (match?.[1]) {
        return match[1];
      }
    } catch {}
  }

  return null;
}

async function ensureSchemaVersionsTable(client: Client): Promise<void> {
  await client.query(`
    create table if not exists schema_versions (
      name text primary key,
      version text not null,
      updated_at bigint not null
    )
  `);
}

async function getPendingMigrations(
  client: Client,
  migrationsPath: string,
): Promise<string[]> {
  const files = (await readdir(migrationsPath))
    .filter((entry) => entry.endsWith(".sql"))
    .sort((left, right) => left.localeCompare(right));
  const result = await client.query<{ version: string }>(
    "select version from schema_versions where name = $1",
    ["postgres_schema"],
  );
  const currentVersion = result.rows[0]?.version ?? null;

  if (!currentVersion) {
    return files;
  }

  return files.filter((entry) => entry.localeCompare(currentVersion) > 0);
}
