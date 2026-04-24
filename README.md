# Serverless Sync

[Live demo](https://serverlesssync.com)

Serverless Sync is a small local-first sync engine demo that runs on Cloudflare primitives. The browser keeps a local SQLite copy, writes feel instant, offline work is queued, and Workers plus Durable Objects move accepted changes back to the upstream database.

The demo shows the basic shape of a sync system: named queries and mutators, app-owned authorization callbacks, live query subscriptions, and a simple latest-write-wins conflict strategy. It is a sketch, not a production-ready database layer, but it explores how much sync infrastructure can be built without owning an always-running server.
