import { defineConfig } from "drizzle-kit";

export default defineConfig({
  dialect: "postgresql",
  schema: "./app/lib/sync/server/drizzle/schema.postgres.ts",
  out: "./app/lib/sync/server/drizzle/postgres-migrations",
});
