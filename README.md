# Serverless Sync

[Live demo](https://serverlesssync.com)

Serverless Sync is a small local-first sync engine demo that runs on Cloudflare primitives. The browser keeps a local SQLite copy, writes feel instant, offline work is queued, and Workers plus Durable Objects move accepted changes back to the upstream database.

The demo shows the basic shape of a sync system: named queries and mutators, app-owned authorization callbacks, live query subscriptions, and a simple latest-write-wins conflict strategy. It is a sketch, not a production-ready database layer, but it explores how much sync infrastructure can be built without owning an always-running server.

## Local development

1. Install dependencies with `npm install`.
2. Copy `.dev.vars.example` to `.dev.vars` and replace `CALLBACK_SHARED_SECRET` with a long random value.
3. Start the app and local connector with `npm run dev`.

Useful commands:

- `npm run dev:app` starts only the Vite app.
- `npm run dev:connector` starts only the connector worker on `http://127.0.0.1:8788`.
- `npm run typecheck` regenerates routes and runs TypeScript checks.
- `npm run build` regenerates routes and creates a production build.
