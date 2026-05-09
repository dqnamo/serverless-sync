# Serverless Sync

[Live demo](https://serverlesssync.com)

Serverless Sync is a local-first sync engine demo built on Cloudflare primitives. The browser keeps a local SQLite copy, writes feel instant, offline work is queued, and Workers plus Durable Objects move accepted changes back to the upstream database.

The demo shows the basic shape of a sync system:

- named queries and mutators
- app-owned authorization callbacks
- live query subscriptions
- a simple latest-write-wins conflict strategy

It is a sketch, not a production-ready database layer, but it explores how much sync infrastructure can be built without owning an always-running server.

## Stack

- React 19 + React Router 7 + Vite
- Cloudflare Workers + Durable Objects + D1
- local SQLite in the browser via `@sqlite.org/sqlite-wasm`
- Drizzle migrations and Kysely-powered query building

## Local Development

### Requirements

- Node.js 20+
- npm

The npm scripts use the repo-local Wrangler install, so you do not need a global `wrangler` binary.

### Setup

1. Install dependencies:

   ```bash
   npm install
   ```

2. Create local env vars:

   ```bash
   cp .dev.vars.example .dev.vars
   ```

3. Apply local D1 migrations for the connector worker:

   ```bash
   npm run db:migrate:local
   ```

4. Start the app and local connector worker:

   ```bash
   npm run dev
   ```

This starts:

- the Vite app
- the route generator watcher
- the `db-connector` Worker on `http://127.0.0.1:8788`

If you only need the frontend app, run:

```bash
npm run dev:app
```

If you only need the connector worker, run:

```bash
npm run dev:connector
```

## Environment

Copy the values from [`.dev.vars.example`](./.dev.vars.example) and set:

- `CALLBACK_SHARED_SECRET`
- `DB_CONNECTOR_WORKER_URL`

Use the same callback secret for the app worker and the connector worker.

## Database Tasks

Generate D1 migrations:

```bash
npm run db:generate
```

Generate Postgres migrations:

```bash
npm run db:generate:postgres
```

Initialize or update the Postgres schema:

```bash
npm run db:init:postgres
```

`db:init:postgres` reads the connection string from `SYNC_DATABASE_URL`, `DATABASE_URL`, `CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_SYNC_DATABASE`, or a local Wrangler config when available.

Apply the remote D1 migrations used by the connector worker:

```bash
npm run db:migrate:remote
```

## Quality Checks

```bash
npm run typecheck
npm run lint
```

Format the repo with:

```bash
npm run format
```

## Deployment

Deploy both Workers with:

```bash
npm run deploy
```

Or deploy them separately:

```bash
npm run deploy:db-connector
npm run deploy:app
```

Before deploying, authenticate Wrangler and make sure the production Worker variables and D1 bindings are configured in Cloudflare.
