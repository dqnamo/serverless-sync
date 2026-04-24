import { defineConfig } from "drizzle-kit";

export default defineConfig({
  dialect: "sqlite",
  schema: "./app/lib/sync/server/drizzle/schema.ts",
  out: "./app/lib/sync/server/drizzle/migrations",
});
